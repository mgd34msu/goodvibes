/**
 * The one reading of what a shell command runs, shared by every gate rule that
 * looks at programs: the owner's never-run rules (never-run.ts), the
 * unrecoverable deletions (unrecoverable-commands.ts), the recipients of a
 * shell send (send-recipients.ts) and the ask's consequence sentence
 * (permissions/ask-consequence.ts). Each of them is a visitor of the programs
 * this walk finds.
 *
 * What is read:
 * - each command through `sudo`, `env`, `xargs`, `timeout`, `setsid`, `flock`,
 *   `watch`, `systemd-run`, `script -c`, `parallel`, `busybox` and the other
 *   wrappers, their options and the values those options take;
 * - into `sh -c` / `bash -c` / `eval` strings, `env -S` strings, `$(...)` and
 *   backticks, `find -exec`, an `alias` definition;
 * - through the shell's own grouping and keywords: `( ... )`, `{ ...; }`,
 *   `if` / `then` / `else` / `do` / `while` / `until` / `!`, a `case` branch
 *   and a function definition;
 * - a shell script the command runs (`sh tidy.sh`, `bash -o pipefail
 *   tidy.sh`, `./tidy.sh`, `source x.sh`, `bash < tidy.sh`), read from disk
 *   and read as commands when it is shell; a script in another language, and
 *   text the parser cannot read, go to the visitor's `onCode` when it has one.
 *   A relative path is resolved against the working directory as the `cd` and
 *   `pushd` earlier in the same command text left it (`cd scripts &&
 *   ./release.sh` reads `scripts/release.sh`), and `~/` against the home
 *   directory;
 * - quoting removed the way the shell removes it (`g''it`, `"git"`, `g\it`),
 *   with each word marked when the shell builds it as the command runs (a
 *   variable or a substitution in it).
 *
 * A command nested deeper than the walk reads answers `tooDeep`, a script too
 * large to read answers `onScriptTooLarge`, and a script the walk cannot read
 * answers `onUnread`: one that does not exist when the call is judged (the
 * command may write it first) or cannot be opened, one a shell reads from its
 * standard input (`echo ... | sh`, a here-document), and a relative one after
 * a `cd` code cannot follow (`cd "$DIR"`, `cd -`, `popd`). A visitor that must
 * fail closed can. A compiled program is not read: what it runs is its own.
 *
 * Command text the shell builds as the command runs (`bash -c "$CMD"`,
 * `eval "$X"`, `flock -c "$C"`) is still read as written, each variable or
 * substitution in it one built word, so `sh -c "cd $DIR && make"` reads `make`
 * and a variable that is only a `cd` target or an argument stays an argument.
 * When such text leaves the program itself to the variable (`bash -c "$CMD"`),
 * and when the script a shell or `source` is handed is a built path
 * (`sh "$F"`), what runs cannot be known when the call is judged: that answers
 * `onUnread`, naming the text as built when the command runs.
 *
 * Cost: one parse of each command text; per shell script a command runs, one
 * stat and one read of at most 256 KiB, each script once per walk.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { CommandNode, ShellNode } from '../runtime/permissions/normalization/ast.js';
import { parseCommandASTBounded } from '../runtime/permissions/normalization/parser.js';
import {
  COMPOUND_CONTINUATION_KEYWORDS,
  decodeAnsiCBody,
  findAnsiCQuoteClose,
  findArithmeticParenClose,
  findBacktickClose,
  findBalancedParenClose,
  findParamExpansionClose,
  findUnquotedCaseCloseParen,
  isStandaloneRedirectOperator,
  lineContinuationLength,
  skipAnsiCQuote,
  skipBacktick,
  skipBalancedParen,
  skipLineContinuations,
  skipParamExpansion,
} from '../runtime/permissions/normalization/tokenizer.js';
import { isEnvAssignmentToken } from '../runtime/permissions/normalization/canonicalizer.js';
import type { ShellCommandAt } from '../runtime/permissions/exec-command-text.js';

export { findUnquotedCaseCloseParen };

/** How a wrapper program reads the words after it to find the program it runs. */
interface WrapperSpec {
  /** Options that take the next word as their value. */
  readonly valueFlags?: ReadonlySet<string>;
  /** Options whose value is a command string the wrapper runs (`flock -c`, `script -c`, `env -S`). */
  readonly commandFlags?: ReadonlySet<string>;
  /** Words that are not options and come before the program (`timeout`'s duration, `flock`'s lock file). */
  readonly positionals?: number;
  /** Optional pattern a positional word must match to be consumed before the program (`taskset` CPU mask, `chrt` priority). */
  readonly positionalPattern?: RegExp;
  /** False when the words after the options are not a program (`script` runs only what `-c` names). */
  readonly runsRest?: false;
  /** The program receives arguments the command line does not show (`xargs`, `parallel`). */
  readonly inputArgs?: true;
}

const flags = (...values: string[]): ReadonlySet<string> => new Set(values);

/** GNU `parallel` short options that consume a value argument. */
export const PARALLEL_SHORT_VALUE_FLAGS: readonly string[] = [
  '-j', '-P', '-S', '-a', '-I', '-d', '-E', '-n', '-N', '-L', '-l', '-s', '-C', '-J',
];

/** GNU `parallel` short and long options that consume a following value argument. */
export const PARALLEL_VALUE_FLAGS: ReadonlySet<string> = flags(
  ...PARALLEL_SHORT_VALUE_FLAGS,
  '--jobs', '--max-procs', '--sshlogin', '--slf', '--sshloginfile', '--ssh', '--sshdelay',
  '--joblog', '--arg-file', '--argfile', '--arg-sep', '--arg-file-sep', '--delimiter', '--eof',
  '--replace', '--max-args', '--max-replace-args', '--max-lines', '--max-chars', '--colsep',
  '--wd', '--workdir', '--tmpdir', '--rpl', '--results', '--res', '--result',
  '--tagstring', '--header', '--delay', '--timeout', '--retries', '--halt', '--halt-on-error',
  '--env', '--filter', '--block', '--block-size', '--blocksize', '--recstart', '--recend',
  '--load', '--memfree', '--memsuspend', '--limit', '--nice',
  '--basefile', '--bf', '--transferfile', '--tf', '--return', '--trc',
  '--profile', '--semaphorename', '--id', '--semaphoretimeout', '--st',
  '--compress-program', '--decompress-program', '--shard', '--bin', '--rseed',
  '--parens', '--sqlmaster', '--sqlworker', '--sqlandworker', '--dburl',
  '--controlpath', '--minversion', '--termseq',
);

/**
 * GNU `parallel` long options that execute arbitrary code/commands, load options or inputs
 * from external files/profiles/databases, or redefine replacement/separator syntax.
 * Always fail closed in both `command-walk.ts` and `product-commands.ts`.
 */
export const PARALLEL_OPAQUE_LONG_FLAGS: ReadonlySet<string> = flags(
  '--arg-file', '--argfile', '--rpl', '--parens', '--arg-sep', '--arg-file-sep', '--colsep',
  '--filter', '--ssh', '--sshlogin', '--slf', '--sshloginfile', '--profile',
  '--limit', '--compress-program', '--decompress-program',
  '--sqlmaster', '--sqlworker', '--sqlandworker', '--dburl',
  '--pipepart', '--shebang', '--shebang-wrap',
);

export const PARALLEL_OTHER_FOR_A: ReadonlySet<string> = new Set(PARALLEL_SHORT_VALUE_FLAGS.filter((f) => f !== '-a'));
export const PARALLEL_OTHER_FOR_C: ReadonlySet<string> = new Set(PARALLEL_SHORT_VALUE_FLAGS.filter((f) => f !== '-C'));
export const PARALLEL_OTHER_FOR_I: ReadonlySet<string> = new Set(PARALLEL_SHORT_VALUE_FLAGS.filter((f) => f !== '-I'));
export const PARALLEL_OTHER_FOR_J: ReadonlySet<string> = new Set(PARALLEL_SHORT_VALUE_FLAGS.filter((f) => f !== '-J'));
export const PARALLEL_OTHER_FOR_S: ReadonlySet<string> = new Set(PARALLEL_SHORT_VALUE_FLAGS.filter((f) => f !== '-S'));

export type ParallelOptionMatch =
  | { readonly kind: 'opaque'; readonly reason: string }
  | { readonly kind: 'replace'; readonly value: string; readonly step: number }
  | { readonly kind: 'value'; readonly step: number };

/** Shared GNU `parallel` option parser used by both `command-walk.ts` and `product-commands.ts`. */
export function matchParallelOption(
  opt: string,
  nextOpt: string | undefined,
): ParallelOptionMatch | undefined {
  if (opt.startsWith('--')) {
    const eq = opt.indexOf('=');
    const flag = eq > 0 ? opt.slice(0, eq) : opt;
    if (flag === '--replace') {
      if (eq > 0) {
        return { kind: 'replace', value: opt.slice(eq + 1) || '{}', step: 1 };
      }
      if (nextOpt !== undefined && nextOpt !== '--' && nextOpt !== ':::' && nextOpt !== ':::+' && nextOpt !== '::::' && nextOpt !== '::::+') {
        return { kind: 'replace', value: nextOpt || '{}', step: 2 };
      }
      return { kind: 'replace', value: '{}', step: 1 };
    }
    if (PARALLEL_OPAQUE_LONG_FLAGS.has(flag)) {
      return { kind: 'opaque', reason: `commands parallel runs with ${flag}` };
    }
    if (flag === '--tagstring') {
      const tagVal = eq > 0 ? opt.slice(eq + 1) : nextOpt;
      if (tagVal !== undefined && tagVal.includes('{')) {
        return { kind: 'opaque', reason: 'commands parallel runs with a --tagstring replacement expression' };
      }
      if (eq < 0) return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
      return undefined;
    }
    if (eq < 0 && PARALLEL_VALUE_FLAGS.has(flag)) {
      return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
    }
    return undefined;
  }
  if (!opt.startsWith('-') || opt.length < 2) return undefined;
  if (matchShortValueFlag(opt, nextOpt, 'a', PARALLEL_OTHER_FOR_A) !== undefined) {
    return { kind: 'opaque', reason: 'commands parallel reads from an argument file' };
  }
  if (matchShortValueFlag(opt, nextOpt, 'C', PARALLEL_OTHER_FOR_C) !== undefined) {
    return { kind: 'opaque', reason: 'commands parallel splits inputs with -C/--colsep' };
  }
  if (matchShortValueFlag(opt, nextOpt, 'J', PARALLEL_OTHER_FOR_J) !== undefined) {
    return { kind: 'opaque', reason: 'commands parallel loads from a profile' };
  }
  if (matchShortValueFlag(opt, nextOpt, 'S', PARALLEL_OTHER_FOR_S) !== undefined) {
    return { kind: 'opaque', reason: 'commands parallel runs via sshlogin' };
  }
  const shortI = matchShortValueFlag(opt, nextOpt, 'I', PARALLEL_OTHER_FOR_I);
  if (shortI !== undefined) {
    return { kind: 'replace', value: shortI.value || '{}', step: shortI.step };
  }
  if (consumesNextValueFlag(opt, PARALLEL_VALUE_FLAGS)) {
    return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
  }
  return undefined;
}

const MAX_PARALLEL_COMBINATIONS = 64;

/**
 * Parses GNU `parallel` `:::` / `:::+` input groups starting at the first separator
 * and expands their Cartesian (`:::`) / linked (`:::+`) combinations up to `maxCombinations`.
 * Returns `undefined` when any group is empty or the combination count exceeds `maxCombinations`.
 */
export function expandParallelInputGroups<W>(
  tokens: readonly W[],
  separatorOf: (token: W) => ':::' | ':::+' | undefined,
  maxCombinations = MAX_PARALLEL_COMBINATIONS,
): { readonly groups: readonly (readonly W[])[]; readonly combinations: readonly (readonly W[])[] } | undefined {
  const rawGroups: Array<{ readonly linked: boolean; readonly items: W[] }> = [];
  for (const token of tokens) {
    const sep = separatorOf(token);
    if (sep !== undefined) {
      rawGroups.push({ linked: sep === ':::+', items: [] });
      continue;
    }
    const current = rawGroups[rawGroups.length - 1];
    if (current !== undefined) current.items.push(token);
  }
  if (rawGroups.length === 0 || rawGroups.some((g) => g.items.length === 0)) {
    return undefined;
  }
  const slots: Array<readonly (readonly W[])[]> = [];
  for (const group of rawGroups) {
    if (group.linked && slots.length > 0) {
      slots[slots.length - 1] = [...slots[slots.length - 1]!, group.items];
    } else {
      slots.push([group.items]);
    }
  }
  const slotTuples: Array<Array<readonly W[]>> = [];
  let total = 1;
  for (const slot of slots) {
    const slotSize = Math.max(...slot.map((items) => items.length));
    total *= slotSize;
    if (total > maxCombinations) return undefined;
    const tuples: Array<readonly W[]> = [];
    for (let k = 0; k < slotSize; k += 1) {
      tuples.push(slot.map((items) => items[k % items.length]!));
    }
    slotTuples.push(tuples);
  }
  let combinations: Array<readonly W[]> = [[]];
  for (const tuples of slotTuples) {
    const next: Array<readonly W[]> = [];
    for (const prefix of combinations) {
      for (const tuple of tuples) {
        next.push([...prefix, ...tuple]);
      }
    }
    combinations = next;
  }
  return {
    groups: rawGroups.map((g) => g.items),
    combinations,
  };
}

function applyParallelTransform(value: string, mod: string): string {
  const stripExt = (s: string): string => {
    const slash = s.lastIndexOf('/');
    const dot = s.lastIndexOf('.');
    return dot > slash + 1 ? s.slice(0, dot) : s;
  };
  const base = (s: string): string => {
    const slash = s.lastIndexOf('/');
    return slash >= 0 ? s.slice(slash + 1) : s;
  };
  const dir = (s: string): string => {
    const slash = s.lastIndexOf('/');
    return slash > 0 ? s.slice(0, slash) : slash === 0 ? '/' : '.';
  };
  switch (mod) {
    case '': return value;
    case '.': return stripExt(value);
    case '/': return base(value);
    case '//': return dir(value);
    case '/.': return stripExt(base(value));
    default: return value;
  }
}

function substituteParallelTemplate(
  template: string,
  combo: readonly ShellWord[],
  replaceToken: string | undefined,
): string | undefined {
  const joinedAll = combo.map((w) => w.text).join(' ');
  let working = template;
  if (replaceToken !== undefined && replaceToken.length > 0 && replaceToken !== '{}') {
    working = working.split(replaceToken).join(joinedAll);
  }
  let unreadable = false;
  const result = working.replace(/\{([^}]*)\}/g, (_match, inner: string) => {
    const parsed = /^(\d*)(\.|\/\/|\/\.|\/|)$/.exec(inner);
    if (parsed === null) {
      unreadable = true;
      return '';
    }
    const numStr = parsed[1]!;
    const mod = parsed[2]!;
    if (numStr.length === 0) {
      return applyParallelTransform(joinedAll, mod);
    }
    const idx = Number.parseInt(numStr, 10);
    if (!Number.isSafeInteger(idx) || idx < 1 || idx > combo.length) {
      unreadable = true;
      return '';
    }
    return applyParallelTransform(combo[idx - 1]!.text, mod);
  });
  return unreadable ? undefined : result;
}

/** Programs that run the command after them: `sudo rm -rf x` is `rm -rf x`. */
const WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map<string, WrapperSpec>([
  ['sudo', {
    valueFlags: flags(
      '-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D', '-R', '-T',
      '--user', '--group', '--chdir', '--prompt', '--command-timeout', '--close-from', '--host', '--other-user', '--role', '--type', '--chroot',
    ),
  }],
  ['doas', { valueFlags: flags('-u', '-C') }],
  ['env', { valueFlags: flags('-u', '-C', '-a', '--unset', '--chdir', '--argv0'), commandFlags: flags('-S', '--split-string') }],
  ['nice', { valueFlags: flags('-n', '--adjustment') }],
  ['nohup', {}],
  ['time', { valueFlags: flags('-f', '--format', '-o', '--output') }],
  ['timeout', { valueFlags: flags('-s', '-k', '--signal', '--kill-after'), positionals: 1 }],
  ['stdbuf', { valueFlags: flags('-i', '-o', '-e', '--input', '--output', '--error') }],
  ['ionice', { valueFlags: flags('-c', '-n', '-p', '--class', '--classdata') }],
  ['command', {}],
  ['builtin', {}],
  ['exec', { valueFlags: flags('-a') }],
  ['xargs', { valueFlags: flags('-I', '-n', '-P', '-L', '-d', '-a', '-E', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'), inputArgs: true }],
  ['chronic', {}],
  ['unbuffer', {}],
  ['setsid', {}],
  ['flock', { valueFlags: flags('-w', '--wait', '--timeout', '-E', '--conflict-exit-code', '--start', '--length'), commandFlags: flags('-c', '--command'), positionals: 1 }],
  ['watch', { valueFlags: flags('-n', '--interval', '-q', '--equexit', '-s', '--shotsdir') }],
  ['chrt', { valueFlags: flags('-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'), positionals: 1, positionalPattern: /^\d+$/ }],
  ['taskset', { positionals: 1, positionalPattern: /^(?:0x)?[0-9a-fA-F]+$/ }],
  ['caffeinate', { valueFlags: flags('-w', '-t') }],
  ['systemd-run', {
    valueFlags: flags('-u', '--unit', '-p', '--property', '-M', '--machine', '-H', '--host', '--description', '--slice', '-E', '--setenv',
      '--uid', '--gid', '--nice', '--working-directory', '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive',
      '--on-calendar', '--timer-property', '--path-property', '--socket-property'),
  }],
  ['script', {
    valueFlags: flags('-T', '--log-timing', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-E', '--echo', '-m', '--logging-format', '-o', '--output-limit'),
    commandFlags: flags('-c', '--command'), positionals: 1, runsRest: false,
  }],
  ['parallel', {
    valueFlags: PARALLEL_VALUE_FLAGS,
    inputArgs: true,
  }],
  ['busybox', {}],
]);

/** Shells: their `-c` string is a command, and a file they are handed is a script. */
export const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'ash']);
/** How deeply nested commands are read (`bash -c "bash -c ..."`, scripts that run scripts). */
const MAX_DEPTH = 6;
/** A script larger than this is not read: what it runs cannot be checked. */
const MAX_SCRIPT_BYTES = 256 * 1024;
/** How much of a file is read to tell a script from a compiled program. */
const HEAD_BYTES = 1024;

/** One word of a command as the shell hands it to the program. */
export interface ShellWord {
  /** Its text with quoting removed; a built word keeps what is written (`$X`, `$(printf git)`). */
  readonly text: string;
  /** The shell builds it as the command runs: a variable or a substitution in it. */
  readonly built: boolean;
  /** The original raw token text before quote removal, when parsed from shell source. */
  readonly raw?: string | undefined;
}

/** One program a command runs, as a visitor sees it. */
export interface ProgramRun {
  /** The program's base name, lowercased (`rm` for `/bin/rm`). */
  readonly name: string;
  /** The program's name is built when the command runs (`$(printf git) push`, `$CMD`). */
  readonly built: boolean;
  /** Its arguments; a built argument keeps its written text. */
  readonly args: readonly string[];
  /** The arguments whose text is known before the command runs, in order. */
  readonly staticArgs: readonly string[];
  /** Some argument is built when the command runs. */
  readonly builtArgs: boolean;
  /** The program receives arguments the command line does not show (under `xargs`, `parallel`, `find -exec`). */
  readonly inputArgs: boolean;
}

/** Answers for one program run; `undefined` lets the walk go on. */
export type ProgramVisitor<T> = (run: ProgramRun) => T | undefined;

export interface CommandWalkOptions<T> {
  /** Where a relative script path is read from; without one only absolute script paths are read. */
  readonly directory: string | undefined;
  /** The answer for a command nested deeper than the walk reads. */
  readonly tooDeep: (name: string) => T | undefined;
  /** The answer for a shell script too large to read. */
  readonly onScriptTooLarge: (path: string) => T | undefined;
  /**
   * The answer for a script a command runs that the walk cannot read, `what`
   * naming it (`the script ./release.sh, which ...`): missing or unreadable when
   * the call is judged, read from a shell's standard input, or relative to a
   * directory only known when the command runs.
   */
  readonly onUnread?: ((what: string) => T | undefined) | undefined;
  /** The answer for code that is not shell (a script in another language, text the parser cannot read). */
  readonly onCode?: ((text: string) => T | undefined) | undefined;
  /** Restates an answer found inside a script a command runs. */
  readonly fromScript?: ((path: string, found: T) => T) | undefined;
  /** False to leave scripts unread (the answer is about the command line alone). */
  readonly readScripts?: boolean | undefined;
}

/** One walk: what it reads shares the scripts it has read, so a script that runs itself is read once. */
export interface CommandWalker<T> {
  /**
   * The first answer for a command text a shell reads, run in `cwd` when the
   * command names its own directory (an exec entry's `cwd`, relative to the
   * walk's directory or absolute), else in the walk's directory.
   */
  command(text: string, cwd?: string | undefined): T | undefined;
  /** The first answer for a program started with this argv, no shell reading it. */
  argv(program: string, args: readonly string[]): T | undefined;
}

/** A word as the shell hands it to a program: quotes, ANSI-C escapes, and escaping backslashes removed. */
export function shellWord(value: string): string {
  let out = '';
  let quote: '"' | '\'' | undefined;
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (quote === '\'') {
      if (char === '\'') quote = undefined; else out += char;
      continue;
    }
    if (quote === undefined && char === '$' && value[index + 1] === '\'') {
      const close = findAnsiCQuoteClose(value, index);
      const body = value.slice(index + 2, close >= 0 ? close : value.length);
      out += decodeAnsiCBody(body);
      index = close >= 0 ? close : value.length - 1;
      continue;
    }
    if (quote === undefined && char === '$' && value[index + 1] === '"') {
      quote = '"';
      index++;
      continue;
    }
    if (char === '\\') {
      const cont = lineContinuationLength(value, index);
      if (cont > 0) {
        index += cont - 1;
        continue;
      }
      const next = value[index + 1];
      if (next === undefined) { out += char; continue; }
      // Inside double quotes a backslash escapes only `$`, a backtick, `"`, `\` and a newline.
      if (quote === '"' && !'$`"\\\n'.includes(next)) { out += char; continue; }
      index++;
      if (next !== '\n') out += next;
      continue;
    }
    if (char === '"') { quote = quote === '"' ? undefined : '"'; continue; }
    if (char === '\'' && quote === undefined) { quote = '\''; continue; }
    out += char;
  }
  return out;
}

export const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1).toLowerCase();

/** Whether a raw token is expanded when the command runs: a variable, substitution, or unclosed ANSI-C quote. */
export function expandsAtRun(raw: string): boolean {
  let quote: '' | '"' | '\'' = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '\'') {
      if (ch === '\'') quote = '';
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(raw, i);
      if (cont > 0) {
        i += cont - 1;
        continue;
      }
      if (ch === '\\' && i + 1 < raw.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      if (ch === '$' || ch === '`') return true;
      continue;
    }
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont - 1;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      i++;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(raw, i + 1);
      if (raw[afterDollar] === '\'') {
        const close = findAnsiCQuoteClose(raw, i);
        if (close < 0) return true;
        i = close;
        continue;
      }
      if (raw[afterDollar] === '"') {
        quote = '"';
        i = afterDollar;
        continue;
      }
      return true;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`') return true;
  }
  return false;
}

/**
 * Scans a raw shell fragment for command substitutions (`$(...)`, `` `...` ``) and
 * process substitutions (`<(...)`, `>(...)`), including substitutions nested inside
 * POSIX `${...}` parameter expansions and `$((...))` arithmetic expressions, while
 * respecting single quotes, double quotes, ANSI-C `$'...'`, locale `$"..."`,
 * backslash escapes, line continuations, nested parens, comments, heredocs, and `case` patterns.
 */
export function scanShellSubstitutions(
  text: string,
  inArithmetic = false,
): { readonly substitutions: string[]; readonly unclosed: boolean } {
  const results: string[] = [];
  let unclosed = false;

  const scanRange = (start: number, end: number, inDoubleQuoteParam: boolean): void => {
    let quote: '' | '"' | '\'' = '';
    let i = start;
    while (i < end) {
      const ch = text[i]!;
      if (quote === '\'') {
        if (ch === '\'') {
          quote = '';
          i++;
          continue;
        }
        if (inDoubleQuoteParam) {
          const cont = lineContinuationLength(text, i);
          if (cont > 0 && i + cont <= end) {
            i += cont;
            continue;
          }
          if (ch === '\\' && i + 1 < end) {
            i += 2;
            continue;
          }
          if (ch === '$') {
            const afterDollar = skipLineContinuations(text, i + 1);
            if (afterDollar < end && text[afterDollar] === '{') {
              const close = findParamExpansionClose(text, i, true);
              const spanEnd = close >= 0 && close < end ? close : end;
              if (close < 0 || close >= end) unclosed = true;
              scanRange(afterDollar + 1, spanEnd, true);
              i = close >= 0 && close < end ? close + 1 : end;
              continue;
            }
            if (afterDollar < end && text[afterDollar] === '(') {
              const secondOpen = skipLineContinuations(text, afterDollar + 1);
              if (secondOpen < end && text[secondOpen] === '(') {
                const arithClose = findArithmeticParenClose(text, afterDollar);
                if (arithClose >= 0 && arithClose < end) {
                  scanRange(secondOpen + 1, arithClose - 1, true);
                  i = arithClose + 1;
                  continue;
                }
              }
              const close = findBalancedParenClose(text, i);
              const spanEnd = close >= 0 && close < end ? close : end;
              if (close < 0 || close >= end) unclosed = true;
              const inner = text.slice(afterDollar + 1, spanEnd);
              if (inner.trim()) results.push(inner);
              i = close >= 0 && close < end ? close + 1 : end;
              continue;
            }
          }
          if (ch === '`') {
            const close = findBacktickClose(text, i);
            const spanEnd = close >= 0 && close < end ? close : end;
            if (close < 0 || close >= end) unclosed = true;
            const unescaped = text.slice(i + 1, spanEnd).replace(/\\([`$\\"])/g, '$1');
            if (unescaped.trim()) results.push(unescaped);
            i = close >= 0 && close < end ? close + 1 : end;
            continue;
          }
        }
        i++;
        continue;
      }
      if (quote === '"') {
        const cont = lineContinuationLength(text, i);
        if (cont > 0 && i + cont <= end) {
          i += cont;
          continue;
        }
        if (ch === '\\' && i + 1 < end) {
          i += 2;
          continue;
        }
        if (ch === '"') {
          quote = '';
          i++;
          continue;
        }
        if (ch === '$') {
          const afterDollar = skipLineContinuations(text, i + 1);
          if (afterDollar < end && text[afterDollar] === '{') {
            const close = findParamExpansionClose(text, i, true);
            const spanEnd = close >= 0 && close < end ? close : end;
            if (close < 0 || close >= end) unclosed = true;
            scanRange(afterDollar + 1, spanEnd, true);
            i = close >= 0 && close < end ? close + 1 : end;
            continue;
          }
          if (afterDollar < end && text[afterDollar] === '(') {
            const secondOpen = skipLineContinuations(text, afterDollar + 1);
            if (secondOpen < end && text[secondOpen] === '(') {
              const arithClose = findArithmeticParenClose(text, afterDollar);
              if (arithClose >= 0 && arithClose < end) {
                scanRange(secondOpen + 1, arithClose - 1, true);
                i = arithClose + 1;
                continue;
              }
            }
            const close = findBalancedParenClose(text, i);
            const spanEnd = close >= 0 && close < end ? close : end;
            if (close < 0 || close >= end) unclosed = true;
            const inner = text.slice(afterDollar + 1, spanEnd);
            if (inner.trim()) results.push(inner);
            i = close >= 0 && close < end ? close + 1 : end;
            continue;
          }
        }
        if (ch === '`') {
          const close = findBacktickClose(text, i);
          const spanEnd = close >= 0 && close < end ? close : end;
          if (close < 0 || close >= end) unclosed = true;
          const unescaped = text.slice(i + 1, spanEnd).replace(/\\([`$\\"])/g, '$1');
          if (unescaped.trim()) results.push(unescaped);
          i = close >= 0 && close < end ? close + 1 : end;
          continue;
        }
        i++;
        continue;
      }
      const cont = lineContinuationLength(text, i);
      if (cont > 0 && i + cont <= end) {
        i += cont;
        continue;
      }
      if (ch === '\\' && i + 1 < end) {
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(text, i + 1);
        if (!inDoubleQuoteParam && afterDollar < end && text[afterDollar] === '\'') {
          const close = findAnsiCQuoteClose(text, i);
          if (close < 0 || close >= end) {
            unclosed = true;
            i = end;
          } else {
            i = close + 1;
          }
          continue;
        }
        if (afterDollar < end && text[afterDollar] === '"') {
          quote = '"';
          i = afterDollar + 1;
          continue;
        }
        if (afterDollar < end && text[afterDollar] === '{') {
          const close = findParamExpansionClose(text, i, inDoubleQuoteParam);
          const spanEnd = close >= 0 && close < end ? close : end;
          if (close < 0 || close >= end) unclosed = true;
          scanRange(afterDollar + 1, spanEnd, inDoubleQuoteParam);
          i = close >= 0 && close < end ? close + 1 : end;
          continue;
        }
        if (afterDollar < end && text[afterDollar] === '(') {
          const secondOpen = skipLineContinuations(text, afterDollar + 1);
          if (secondOpen < end && text[secondOpen] === '(') {
            const arithClose = findArithmeticParenClose(text, afterDollar);
            if (arithClose >= 0 && arithClose < end) {
              scanRange(secondOpen + 1, arithClose - 1, true);
              i = arithClose + 1;
              continue;
            }
          }
          const close = findBalancedParenClose(text, i);
          const spanEnd = close >= 0 && close < end ? close : end;
          if (close < 0 || close >= end) unclosed = true;
          const inner = text.slice(afterDollar + 1, spanEnd);
          if (inner.trim()) results.push(inner);
          i = close >= 0 && close < end ? close + 1 : end;
          continue;
        }
      }
      if (ch === '\'') {
        if (inDoubleQuoteParam) {
          i++;
          continue;
        }
        quote = '\'';
        i++;
        continue;
      }
      if (ch === '"') {
        quote = '"';
        i++;
        continue;
      }
      if (ch === '<' || ch === '>') {
        const afterRedir = skipLineContinuations(text, i + 1);
        if (afterRedir < end && text[afterRedir] === '(') {
          const close = findBalancedParenClose(text, i);
          const spanEnd = close >= 0 && close < end ? close : end;
          if (close < 0 || close >= end) unclosed = true;
          const inner = text.slice(afterRedir + 1, spanEnd);
          if (inner.trim()) results.push(inner);
          i = close >= 0 && close < end ? close + 1 : end;
          continue;
        }
      }
      if (ch === '`') {
        const close = findBacktickClose(text, i);
        const spanEnd = close >= 0 && close < end ? close : end;
        if (close < 0 || close >= end) unclosed = true;
        const unescaped = text.slice(i + 1, spanEnd).replace(/\\([`$\\])/g, '$1');
        if (unescaped.trim()) results.push(unescaped);
        i = close >= 0 && close < end ? close + 1 : end;
        continue;
      }
      i++;
    }
  };

  scanRange(0, text.length, inArithmetic);
  return { substitutions: results, unclosed };
}

/**
 * Extracts the inner command text of every top-level command substitution
 * (`$(...)`, `` `...` ``) and process substitution (`<(...)`, `>(...)`) in a
 * raw shell fragment, ignoring anything inside single-quoted literals and
 * honouring backslash escapes, double-quoted substitutions, nested parens,
 * comments, heredocs, `case` patterns, and escaped nested backticks.
 */
export function extractShellSubstitutions(text: string): string[] {
  return scanShellSubstitutions(text).substitutions;
}

/**
 * The words a command node runs with (redirections and their targets left
 * out), with what `$(...)`, `<(...)`/`>(...)`, and backticks inside it run
 * and the file a `<` redirection hands it as standard input.
 */
function wordsOf(node: CommandNode): {
  readonly words: ShellWord[];
  readonly nested: string[];
  readonly unclosed: boolean;
  readonly input: ShellWord | undefined;
} {
  const words: ShellWord[] = [];
  const nested: string[] = [];
  let unclosed = false;
  let input: ShellWord | undefined;
  let skipNext = false;
  let inputNext = false;
  const collectSubstitutions = (raw: string): void => {
    const scanned = scanShellSubstitutions(raw);
    for (const inner of scanned.substitutions) nested.push(inner);
    if (scanned.unclosed) unclosed = true;
  };
  for (let tokenIndex = 0; tokenIndex < node.tokens.length; tokenIndex++) {
    const token = node.tokens[tokenIndex]!;
    // An unquoted `#` that begins a word starts a comment, which runs to the end of the line (a script's `#!` line too).
    if (!skipNext && token.value.startsWith('#')) break;
    if (skipNext) {
      skipNext = false;
      collectSubstitutions(token.value);
      if (inputNext) input = { text: shellWord(token.value), built: expandsAtRun(token.value) };
      inputNext = false;
      continue;
    }
    if (token.type === 'redirect') {
      collectSubstitutions(token.value);
      // Standalone redirection operators (`>`, `2>`, `1>&`, `&>`, `<<-`, `<<<`, `{a[b[0]]}>`, ...) take the next token as their target;
      // inline forms (`>file`, `2>&1`) carry it themselves.
      skipNext = isStandaloneRedirectOperator(token.value);
      inputNext = skipNext && /^0?<$/.test(token.value);
      const inline = /^0?<([^<>&].*)$/.exec(token.value)?.[1];
      if (inline !== undefined) input = { text: shellWord(inline), built: expandsAtRun(inline) };
      continue;
    }
    if (token.type === 'subshell') {
      collectSubstitutions(token.value);
      words.push({ text: token.value, built: true, raw: token.value });
      continue;
    }
    collectSubstitutions(token.value);
    words.push({ text: shellWord(token.value), built: expandsAtRun(token.value), raw: token.value });
  }
  return { words, nested, unclosed, input };
}

/** Shell words that open or continue a compound command: the words after them are the command that runs. */
const LEADING_KEYWORDS: ReadonlySet<string> = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
/** Shell words that close a compound command: nothing runs. */
const CLOSING_KEYWORDS: ReadonlySet<string> = new Set(['fi', 'done', 'esac', '}']);
/** Loop and case headers: the words after them are not a program (what `$(...)` in them runs is still read). */
const HEADER_KEYWORDS: ReadonlySet<string> = new Set(['for', 'select', 'case']);
/** Shell options that take the next word as their value. */
const SHELL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--rcfile', '--init-file']);
/** `fish` options whose value is a command string run before the main command/script. */
const FISH_INIT_COMMAND_FLAGS: ReadonlySet<string> = new Set(['-C', '--init-command']);
/** `fish` options whose value is a command string executed instead of a script/stdin. */
const FISH_COMMAND_FLAGS: ReadonlySet<string> = new Set(['-c', '--command']);
/** Value-taking options for `bun` before a subcommand or target command. */
const BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd', '--env-file', '--config', '-F', '--filter', '--shell', '--port',
  '--conditions', '--define', '-d', '--loader', '-l', '--tsconfig-override',
  '--title',
  '--import-map', '--lock', '--ext', '--cert', '--location', '--seed',
  '--log-level', '--main-fields', '--extension-order', '--jsx-factory',
  '--jsx-fragment', '--jsx-import-source', '--jsx-runtime', '--console-depth',
  '--drop', '--feature', '--install', '--unhandled-rejections',
  '--dns-result-order', '--max-http-header-size', '--cpu-prof-interval',
  '--cpu-prof-name', '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir',
  '--cron-title', '--cron-period', '--v8-flags', '--node-modules-dir',
  '--ca-file', '--tls-cipher-list',
]);
/** Extra value-taking options specific to `bunx` / `bun x`. */
const BUNX_EXTRA_VALUE_FLAGS: ReadonlySet<string> = new Set(['-p', '--package']);

/** Saved outer state for one `( ... )` subshell group in `Place.groups`. */
interface GroupFrame {
  readonly dir: string | undefined;
  readonly caseDepth: number;
  readonly pendingCaseIn: boolean;
}

/** Where one command text stands while the walk reads it. */
interface Place {
  /** The directory relative paths resolve against; undefined when none was given or a `cd` went where code cannot follow. */
  dir: string | undefined;
  /** For each `( ... )` group the walk is inside, the outer directory and `case` state to return to when it ends. */
  readonly groups: GroupFrame[];
  /** The text is built when the command runs (a `-c` or `eval` string holding a variable): a built program in it is unknown content. */
  readonly built: boolean;
  /** Nesting depth of active `case ... in ... esac` blocks across segments of this shell. */
  caseDepth: number;
  /** True after a multi-line `case <word>` segment awaiting its matching `in` on a later line. */
  pendingCaseIn: boolean;
}

function pushSubshellGroup(place: Place): void {
  place.groups.push({ dir: place.dir, caseDepth: place.caseDepth, pendingCaseIn: place.pendingCaseIn });
  place.caseDepth = 0;
  place.pendingCaseIn = false;
}

function popSubshellGroup(place: Place): void {
  const frame = place.groups.pop();
  if (frame !== undefined) {
    place.dir = frame.dir;
    place.caseDepth = frame.caseDepth;
    place.pendingCaseIn = frame.pendingCaseIn;
  } else {
    place.dir = undefined;
  }
}

/** What `onUnread` is told for command text built as the command runs. */
const BUILT_COMMAND = 'a command whose text is built when the command runs';

/** What one command runs in. */
interface RunContext {
  readonly place: Place;
  /** A `cd` here does not carry to the commands after it in the same way (a pipeline element, `$(...)`). */
  readonly piped: boolean;
  /** The file a `<` redirection hands the command as standard input. */
  readonly input: ShellWord | undefined;
  /** Active runtime placeholder tokens from enclosing `find -exec` (`{}`) or `xargs -I <tok>`. */
  readonly placeholders?: readonly string[] | undefined;
}

function hasActivePlaceholder(text: string, placeholders: readonly string[] | undefined): boolean {
  return placeholders !== undefined && placeholders.some((tok) => tok.length > 0 && text.includes(tok));
}

function withPlaceholder(ctx: RunContext, token: string): RunContext {
  return {
    ...ctx,
    placeholders: ctx.placeholders !== undefined ? [...ctx.placeholders, token] : [token],
  };
}

/** A path as the shell resolves it from `dir`: `~/` is the home directory; undefined when it depends on what code cannot know. */
function resolvedPath(path: string, dir: string | undefined): string | undefined {
  if (isAbsolute(path)) return path;
  if (path === '~' || path.startsWith('~/')) return join(homedir(), path.slice(2));
  if (path.startsWith('~')) return undefined;
  return dir === undefined ? undefined : resolve(dir, path);
}

/** Where `cd` or `pushd` with these words leaves the shell, or undefined when code cannot follow it. */
function movedTo(name: string, args: readonly ShellWord[], dir: string | undefined): string | undefined {
  let targetIndex = 0;
  while (targetIndex < args.length) {
    const arg = args[targetIndex]!;
    if (arg.built) break;
    if (arg.text === '--') { targetIndex += 1; break; }
    if (arg.text === '-L' || arg.text === '-P' || arg.text === '-e' || arg.text === '-@' || /^-[LPe@]+$/.test(arg.text) || (name === 'pushd' && arg.text === '-n')) {
      targetIndex += 1;
      continue;
    }
    break;
  }
  const target = args[targetIndex];
  if (target === undefined) return name === 'cd' ? homedir() : undefined;
  if (target.built || target.text === '-' || (name === 'pushd' && /^[+-]\d+$/.test(target.text))) return undefined;
  return resolvedPath(target.text, dir);
}

/** Bash compound-command openers allowed after `coproc [NAME]`. */
const COPROC_COMPOUND_OPENERS: ReadonlySet<string> = new Set([
  '{', '(', 'if', 'for', 'select', 'while', 'until', 'case', '[[', '((',
]);

/** Whether `word` is an unquoted literal token equal to `literal`. */
function isUnquotedShellWord(word: ShellWord | undefined, literal: string): boolean {
  return word !== undefined && !word.built && word.text === literal && (word.raw === undefined || word.raw === literal);
}

/** Whether `word` is an unquoted shell continuation or closing keyword (`then`, `do`, `else`, `elif`, `fi`, `done`, `esac`, `}`). */
function isUnquotedContinuationOrClosingKeyword(word: ShellWord | undefined): boolean {
  return (
    word !== undefined
    && !word.built
    && COMPOUND_CONTINUATION_KEYWORDS.has(word.text)
    && (word.raw === undefined || word.raw === word.text)
  );
}

/** Finds the matching unquoted `)` for the unquoted `(` at `openIndex`, or `-1` when unclosed in `list`. */
function findMatchingSubshellClose(list: readonly ShellWord[], openIndex: number): number {
  let depth = 0;
  for (let pos = openIndex; pos < list.length; pos++) {
    const entry = list[pos];
    if (isUnquotedShellWord(entry, '(')) {
      depth++;
    } else if (isUnquotedShellWord(entry, ')')) {
      depth--;
      if (depth === 0) return pos;
    }
  }
  return -1;
}

/** Finds the first unquoted `)` at paren depth 0 starting at `startIndex` (closing an outer subshell group), or `-1`. */
function findUnmatchedSubshellClose(list: readonly ShellWord[], startIndex: number): number {
  let depth = 0;
  for (let pos = startIndex; pos < list.length; pos++) {
    const entry = list[pos];
    if (isUnquotedShellWord(entry, '(')) {
      depth++;
    } else if (isUnquotedShellWord(entry, ')')) {
      if (depth === 0) return pos;
      depth--;
    }
  }
  return -1;
}

/** Whether `word` opens a Bash compound command after `coproc NAME`. */
function isCoprocCompoundWord(word: ShellWord | undefined): boolean {
  if (word === undefined || word.built) return false;
  if (word.raw !== undefined) {
    if (COPROC_COMPOUND_OPENERS.has(word.raw)) return true;
    return word.raw.startsWith('(') || word.raw.startsWith('{');
  }
  return COPROC_COMPOUND_OPENERS.has(word.text) || word.text.startsWith('(') || word.text.startsWith('{');
}

/**
 * Takes the `(` that opens a group off the front of a command's words and the
 * `)` that closes one off its end, recording where each group started. Returns
 * the words and how many groups end with this command.
 */
function ungroup(list: readonly ShellWord[], place: Place): { readonly list: ShellWord[]; readonly closes: number } {
  const out = [...list];
  while (out.length > 0 && !out[0]!.built && out[0]!.text.startsWith('(') && (out[0]!.raw === undefined || out[0]!.raw.startsWith('('))) {
    const first = out[0]!;
    // Keep a single balanced `(( ... ))` token intact so `words()` can re-parse its inner text
    // as nested POSIX subshells instead of collapsing its words into one literal string.
    if (
      first.raw !== undefined
      && first.raw.startsWith('((')
      && first.raw.endsWith('))')
      && findArithmeticParenClose(first.raw, 0) === first.raw.length - 1
    ) {
      break;
    }
    // Keep empty `()`, an active multi-line `case` branch `(pat) cmd`, or a subshell with trailing tokens `( ... ) <rest>` intact for `words()`.
    if (isUnquotedShellWord(first, '(')) {
      if (isUnquotedShellWord(out[1], ')')) break;
      if (
        place.caseDepth > 0
        && place.groups.length === 0
        && out.length > 3
        && isUnquotedShellWord(out[2], ')')
        && !isUnquotedContinuationOrClosingKeyword(out[3])
      ) {
        break;
      }
      const closeAt = findMatchingSubshellClose(out, 0);
      if (closeAt >= 0 && closeAt < out.length - 1) break;
    }
    pushSubshellGroup(place);
    const rest = first.text.slice(1);
    const restRaw = first.raw !== undefined && first.raw.startsWith('(') ? first.raw.slice(1) : first.raw;
    if (rest) out[0] = { text: rest, built: false, raw: restRaw }; else out.shift();
  }
  let closes = 0;
  while (place.groups.length > closes && out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.built || !last.text.endsWith(')') || (last.raw !== undefined && !last.raw.endsWith(')'))) break;
    const rest = last.text.slice(0, -1);
    const restRaw = last.raw !== undefined && last.raw.endsWith(')') ? last.raw.slice(0, -1) : last.raw;
    if (rest) out[out.length - 1] = { text: rest, built: false, raw: restRaw }; else out.pop();
    closes++;
  }
  return { list: out, closes };
}

/** What reading one script found: its text, or why there is none. */
type ScriptRead =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'seen' | 'program' | 'not-a-file' | 'missing' | 'too-large' };

/** Whether a script reads as shell: a shell shebang, or none. */
function isShellScript(text: string): boolean {
  const first = text.slice(0, 200).split('\n', 1)[0] ?? '';
  if (!first.startsWith('#!')) return true;
  return [...SHELLS].some((shell) => new RegExp(`(^|[/\\s])${shell}(\\s|$)`).test(first));
}

/** `find` predicates that take one following argument as their value (not an action). */
export const FIND_SINGLE_VALUE_PREDICATES: ReadonlySet<string> = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename',
  '-regex', '-iregex', '-lname', '-ilname',
  '-printf', '-fprint', '-fprint0', '-fls',
  '-type', '-xtype', '-user', '-group', '-uid', '-gid', '-perm', '-size',
  '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-used',
  '-Bmin', '-Bnewer', '-Btime', '-flags',
  '-newer', '-anewer', '-cnewer', '-samefile', '-inum', '-links',
  '-maxdepth', '-mindepth', '-fstype', '-context', '-regextype', '-files0-from', '-D',
]);

/** Whether `token` is a `find` predicate or option that consumes one following argument as its value. */
export function isFindSingleValuePredicate(token: string): boolean {
  return FIND_SINGLE_VALUE_PREDICATES.has(token) || /^-newer[aBcm][aBcmt]$/.test(token);
}

/**
 * Splits a GNU `env -S` split-string into argv words (`ShellWord[]`), honoring
 * single/double quotes, `env -S` backslash escapes (`\_`, `\t`, `\n`, `\r`, `\f`,
 * `\v`, `\c`, `\'`, `\"`, `\\`, `\#`, `\$`), and `#` comments at word start,
 * WITHOUT splitting on shell metacharacters (`;`, `|`, `&`, `<`, `>`, `(`, `)`).
 * Reports `dynamic` on unescaped `${...}` expansions and `unclosed` on unterminated quotes.
 */
export function splitEnvSplitString(
  raw: string,
): { readonly words: readonly ShellWord[]; readonly dynamic: boolean; readonly unclosed: boolean } {
  const out: ShellWord[] = [];
  let current = '';
  let hasToken = false;
  let wordBuilt = false;
  let dynamic = false;
  let quote: '' | '\'' | '"' = '';
  let stoppedByBackslashC = false;

  const flush = (): void => {
    if (!hasToken) return;
    out.push({ text: current, built: wordBuilt });
    current = '';
    hasToken = false;
    wordBuilt = false;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '\'') {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '\'' || raw[i + 1] === '\\')) {
        current += raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '\'') {
        quote = '';
        continue;
      }
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === 'c') {
          stoppedByBackslashC = true;
          break;
        }
        if (next === '_' || next === 's') current += ' ';
        else if (next === 't') current += '\t';
        else if (next === 'n') current += '\n';
        else if (next === 'r') current += '\r';
        else if (next === 'f') current += '\f';
        else if (next === 'v') current += '\v';
        else current += next;
        i += 1;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        dynamic = true;
        wordBuilt = true;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      flush();
      continue;
    }
    if (ch === '#' && !hasToken) {
      break;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'c') {
        stoppedByBackslashC = true;
        break;
      }
      if (next === '_' || next === 's') {
        flush();
        i += 1;
        continue;
      }
      hasToken = true;
      if (next === 't') current += '\t';
      else if (next === 'n') current += '\n';
      else if (next === 'r') current += '\r';
      else if (next === 'f') current += '\f';
      else if (next === 'v') current += '\v';
      else current += next;
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      hasToken = true;
      quote = ch;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '{') {
      dynamic = true;
      wordBuilt = true;
    }
    hasToken = true;
    current += ch;
  }
  flush();
  return { words: out, dynamic, unclosed: !stoppedByBackslashC && quote !== '' };
}

/**
 * Decodes GNU `env -S` split-string escape sequences (`\_` → space, `\t`, `\n`,
 * `\r`, `\f`, `\v`, `\s` → space, `\c` → truncate remainder) and reports whether
 * an unescaped `${VAR}` environment expansion is present (which must fail closed).
 */
export function decodeEnvSplitString(raw: string): { readonly text: string; readonly dynamic: boolean } {
  let out = '';
  let dynamic = false;
  let quote: '' | '\'' | '"' = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '\'') {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '\'' || raw[i + 1] === '\\')) {
        out += raw[i + 1] === '\'' ? `'\\''` : '\\';
        i += 1;
        continue;
      }
      if (ch === '\'') {
        quote = '';
        out += '\'';
        continue;
      }
      out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === 'c') break;
        if (next === '_' || next === 's') out += ' ';
        else if (next === 't') out += '\t';
        else if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 'f') out += '\f';
        else if (next === 'v') out += '\v';
        else if (next === '"') out += '\\"';
        else if (next === '\\') out += '\\\\';
        else if (next === '$') out += '\\$';
        else out += next;
        i += 1;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        dynamic = true;
      }
      if (ch === '"') {
        quote = '';
      }
      out += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'c') break;
      if (next === '_' || next === 's') out += ' ';
      else if (next === 't') out += '\t';
      else if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 'f') out += '\f';
      else if (next === 'v') out += '\v';
      else if (next === '\\' || next === '"' || next === '\'' || next === '#' || next === '$') out += `\\${next}`;
      else out += next;
      i += 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '{') {
      dynamic = true;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    }
    out += ch;
  }
  return { text: out, dynamic };
}

/**
 * Whether a file's leading bytes identify a compiled binary program rather than
 * a script. Recognizes ELF, Mach-O, PE/MZ, and WebAssembly magic headers, and
 * matches GNU Bash `check_binary_file` by checking for NUL bytes only within
 * the first line (up to the first newline, bounded to 256 bytes) so a script
 * with a NUL byte on a later line is never dismissed as a compiled binary.
 */
export function isCompiledBinaryHead(head: string): boolean {
  if (
    head.startsWith('\u007fELF')
    || head.startsWith('\u0000asm')
    || head.startsWith('\u00fe\u00ed\u00fa\u00ce')
    || head.startsWith('\u00ce\u00fa\u00ed\u00fe')
    || head.startsWith('\u00fe\u00ed\u00fa\u00cf')
    || head.startsWith('\u00cf\u00fa\u00ed\u00fe')
    || head.startsWith('\u00ca\u00fe\u00ba\u00be')
    || head.startsWith('\u00be\u00ba\u00fe\u00ca')
  ) {
    return true;
  }
  const nl = head.indexOf('\n');
  const firstLine = nl >= 0 ? head.slice(0, Math.min(nl, 256)) : head.slice(0, 256);
  return firstLine.includes('\u0000');
}

/** The first bytes of a file, to tell text from a compiled program. */
function headOf(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, read).toString('latin1');
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether `token` is a flag in `valueFlags` that consumes the NEXT argv token
 * as its value: exact long/short (`--signal`, `-s`) or bundled short flags
 * ending in a short value flag (`-vs` for `timeout`, `-xw` for `flock`, `-nu`
 * for `sudo`). Attached values (`-sKILL`, `--signal=KILL`) return false.
 */
export function consumesNextValueFlag(token: string, valueFlags: ReadonlySet<string>): boolean {
  if (valueFlags.has(token)) return true;
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (!/[A-Za-z0-9]/.test(ch)) return false;
    if (valueFlags.has(`-${ch}`)) {
      return pos === token.length - 1;
    }
  }
  return false;
}

const XARGS_VALUE_SHORT_FLAGS: ReadonlySet<string> = new Set(['n', 'L', 'P', 's', 'E', 'a', 'd']);

/**
 * Scan a bundled short `xargs` flag token character-by-character (stopping at
 * the first value-taking flag) so combinations with `-0`, `-t`, `-r`, etc.
 * (`-0I{}`, `-0I {}`, `-0i`, `-ti`, `-0iX`, `-tiX`, `-0n 1`, `-0n1`, `-0P 4`)
 * advance the argv cursor accurately and extract any replace token.
 */
export function parseXargsShortFlag(
  token: string,
  nextToken: string | undefined,
): { readonly step: number; readonly replaceToken?: string | undefined } | undefined {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return undefined;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === 'I') {
      const tail = token.slice(pos + 1);
      return tail.length > 0
        ? { step: 1, replaceToken: tail }
        : { step: 2, replaceToken: nextToken };
    }
    if (ch === 'i') {
      const tail = token.slice(pos + 1);
      return { step: 1, replaceToken: tail.length > 0 ? tail : '{}' };
    }
    if (ch === 'e' || ch === 'l') {
      return { step: 1 };
    }
    if (XARGS_VALUE_SHORT_FLAGS.has(ch)) {
      const tail = token.slice(pos + 1);
      return { step: tail.length > 0 ? 1 : 2 };
    }
    if (!/[A-Za-z0-9]/.test(ch)) return undefined;
  }
  return { step: 1 };
}

/**
 * Matches a wrapper's working-directory flag (`env -C`/`--chdir`, `sudo -D`/`--chdir`)
 * in exact, `--chdir=value`, bundled short (`-iC`/`-nD`), or attached short (`-C/tmp`) form.
 */
function matchChdirFlag(
  flagWord: ShellWord,
  nextWord: ShellWord | undefined,
  shortChar: 'C' | 'D',
  valueFlags: ReadonlySet<string>,
): { readonly dir: ShellWord | undefined; readonly step: number } | undefined {
  const raw = flagWord.text;
  if (raw === '--chdir') {
    return { dir: nextWord, step: nextWord !== undefined ? 2 : 1 };
  }
  if (raw.startsWith('--chdir=')) {
    return { dir: { text: raw.slice('--chdir='.length), built: flagWord.built }, step: 1 };
  }
  if (raw.startsWith('-') && !raw.startsWith('--') && raw.length >= 2) {
    for (let pos = 1; pos < raw.length; pos += 1) {
      const ch = raw[pos]!;
      if (ch === shortChar) {
        if (pos === raw.length - 1) {
          return { dir: nextWord, step: nextWord !== undefined ? 2 : 1 };
        }
        return { dir: { text: raw.slice(pos + 1), built: flagWord.built }, step: 1 };
      }
      if (!/[A-Za-z]/.test(ch) || valueFlags.has(`-${ch}`)) break;
    }
  }
  return undefined;
}

/**
 * Scans a POSIX short-flag token (`-x`, `-abx`, `-xVAL`, `-abxVAL`) for
 * `targetChar`, stopping early before any character inside the attached value
 * of another value-taking short flag in `otherValueFlags` (single-letter or
 * `-c` entries). Returns the prefix flags before `targetChar`, the extracted
 * value (attached tail or `nextToken`), whether the value was attached, and
 * how many argv tokens were consumed (`1` for attached or missing next token,
 * `2` when `nextToken` is consumed).
 */
export function matchShortValueFlag(
  token: string,
  nextToken: string | undefined,
  targetChar: string,
  otherValueFlags: ReadonlySet<string>,
): { readonly value: string | undefined; readonly step: number; readonly attached: boolean; readonly prefix: string } | undefined {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return undefined;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) {
      const prefix = token.slice(1, pos);
      if (pos === token.length - 1) {
        return { value: nextToken, step: nextToken !== undefined ? 2 : 1, attached: false, prefix };
      }
      return { value: token.slice(pos + 1), step: 1, attached: true, prefix };
    }
    if (!/[A-Za-z]/.test(ch) || otherValueFlags.has(ch) || otherValueFlags.has(`-${ch}`)) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether `token` enables short boolean flag `targetChar` (e.g. `watch -x`)
 * before any value-taking short flag in `valueFlags`, so characters inside an
 * attached value (such as `-n1x`, `-q1x`, `-s/tmp/x`) are never misread as
 * the boolean flag.
 */
export function hasShortBoolFlag(
  token: string,
  targetChar: string,
  valueFlags: ReadonlySet<string>,
): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) return true;
    if (!/[A-Za-z]/.test(ch) || valueFlags.has(ch) || valueFlags.has(`-${ch}`)) return false;
  }
  return false;
}

/**
 * Matches a wrapper's command-string flag in any POSIX/GNU form:
 * - exact long/short (`-S "..."`, `--split-string "..."`, `-c "..."`, `--command "..."`)
 * - `--flag=value` (`--split-string=...`, `--command=...`)
 * - bundled short flags ending in the command flag (`-iS "..."`, `-qc "..."`)
 * - attached short flags (`-S"..."`, `-iS"..."`, `-c"..."`, `-qc"..."`)
 *
 * Stops scanning bundled short flags before any value-taking short flag in
 * `valueFlags` so attached values (e.g. `env -uSomeVar`, `env -CSafe`,
 * `script -Oclean`, `flock -w1c`) are never misread as command flags.
 */
function matchCommandFlag(
  flagWord: ShellWord,
  nextWord: ShellWord | undefined,
  commandFlags: ReadonlySet<string>,
  valueFlags?: ReadonlySet<string>,
): { readonly text: ShellWord | undefined; readonly step: number } | undefined {
  const raw = flagWord.text;
  if (commandFlags.has(raw)) {
    return { text: nextWord, step: nextWord !== undefined ? 2 : 1 };
  }
  if (raw.startsWith('--')) {
    const eq = raw.indexOf('=');
    if (eq > 2 && commandFlags.has(raw.slice(0, eq))) {
      return { text: { text: raw.slice(eq + 1), built: flagWord.built }, step: 1 };
    }
    return undefined;
  }
  if (raw.startsWith('-') && raw.length >= 2) {
    for (let pos = 1; pos < raw.length; pos += 1) {
      const ch = raw[pos]!;
      if (commandFlags.has(`-${ch}`)) {
        if (pos === raw.length - 1) {
          return { text: nextWord, step: nextWord !== undefined ? 2 : 1 };
        }
        return { text: { text: raw.slice(pos + 1), built: flagWord.built }, step: 1 };
      }
      if (!/[A-Za-z]/.test(ch) || valueFlags?.has(`-${ch}`)) break;
    }
  }
  return undefined;
}

/** Starts one walk with its own record of the scripts it has read. */
export function commandWalker<T>(visit: ProgramVisitor<T>, options: CommandWalkOptions<T>): CommandWalker<T> {
  const seen = new Set<string>();

  const descend = (name: string, depth: number, next: () => T | undefined): T | undefined =>
    depth >= MAX_DEPTH ? options.tooDeep(name) : next();

  /** Reads one script once per walk; a compiled program, and what is no file, are not scripts. */
  const readScript = (absolute: string): ScriptRead => {
    if (seen.has(absolute)) return { kind: 'seen' };
    seen.add(absolute);
    let size: number;
    try {
      const stat = statSync(absolute);
      if (!stat.isFile()) return { kind: 'not-a-file' };
      size = stat.size;
    } catch {
      return { kind: 'missing' };
    }
    try {
      // A compiled program is not a script: what it runs is its own.
      if (isCompiledBinaryHead(headOf(absolute))) return { kind: 'program' };
      if (size > MAX_SCRIPT_BYTES) return { kind: 'too-large' };
      const rawText = readFileSync(absolute, 'utf8');
      return { kind: 'text', text: rawText.includes('\u0000') ? rawText.replace(/\u0000/g, '') : rawText };
    } catch {
      return { kind: 'missing' };
    }
  };

  /** What a script run from `place` runs; `shared` when it runs in the same shell (`source`), so its `cd` carries on. */
  const script = (path: string, depth: number, place: Place, shared = false, fromShell = false): T | undefined => {
    if (options.readScripts === false) return undefined;
    return descend(path, depth, () => {
      const absolute = resolvedPath(path, place.dir);
      if (absolute === undefined) return options.onUnread?.(`the script ${path}, in a directory only known when the command runs`);
      const read = readScript(absolute);
      if (read.kind === 'missing') return options.onUnread?.(`the script ${path}, which could not be read (it may not exist until the command runs)`);
      if (read.kind === 'too-large') return options.onScriptTooLarge(path);
      if (read.kind === 'not-a-file') {
        return fromShell ? options.onUnread?.(`the script ${path}, which is not a regular file`) : undefined;
      }
      if (read.kind === 'program') {
        return fromShell ? options.onUnread?.(`the script ${path}, which could not be read as text`) : undefined;
      }
      if (read.kind !== 'text') return undefined;
      const found = isShellScript(read.text)
        ? (shared ? commandIn(read.text, depth + 1, place) : command(read.text, depth + 1, place.dir))
        : options.onCode?.(read.text);
      return found !== undefined && options.fromScript ? options.fromScript(path, found) : found;
    });
  };

  /** Skips leading `bun` / `bunx` options and updates `dir` on `--cwd`. */
  const scanBunOptions = (
    args: readonly ShellWord[],
    startDir: string | undefined,
    extraValueFlags?: ReadonlySet<string>,
  ): { readonly index: number; readonly dir: string | undefined } => {
    let dir = startDir;
    let at = 0;
    while (at < args.length) {
      const arg = args[at]!;
      if (arg.text.startsWith('--cwd=')) {
        const value = arg.text.slice('--cwd='.length);
        dir = arg.built || value.trim() === '' ? undefined : resolvedPath(value, dir);
        at += 1;
        continue;
      }
      if (arg.built) break;
      if (arg.text === '--') { at += 1; break; }
      if (!arg.text.startsWith('-') || arg.text === '-') break;
      if (arg.text === '--cwd') {
        const target = args[at + 1];
        dir = target === undefined || target.built || target.text.trim() === ''
          ? undefined
          : resolvedPath(target.text, dir);
        at += target !== undefined ? 2 : 1;
        continue;
      }
      if (
        consumesNextValueFlag(arg.text, BUN_VALUE_FLAGS)
        || (extraValueFlags !== undefined && consumesNextValueFlag(arg.text, extraValueFlags))
      ) {
        at += 2;
        continue;
      }
      at += 1;
    }
    return { index: at, dir };
  };

  /** A shell started with these words: its `-c` string, the script it is handed, or what it reads from standard input. */
  const shell = (name: string, argWords: readonly ShellWord[], depth: number, ctx: RunContext, inputArgs = false): T | undefined => {
    const checkInitFile = (file: ShellWord | undefined): T | undefined => {
      if (file === undefined || (!file.built && file.text === '')) {
        return options.onUnread?.(`a ${name} init file option with no file path`);
      }
      return file.built ? builtScript(file.text) : script(file.text, depth, ctx.place, true, true);
    };
    let index = 0;
    let commandString = false;
    let fishRanCommand = false;
    let stdin = false;
    while (index < argWords.length) {
      const arg = argWords[index]!;
      if (arg.text.startsWith('--rcfile=') || arg.text.startsWith('--init-file=')) {
        const eq = arg.text.indexOf('=');
        const found = checkInitFile({ text: arg.text.slice(eq + 1), built: arg.built });
        if (found !== undefined) return found;
        index++;
        continue;
      }
      if (name === 'fish') {
        const initMatch = matchCommandFlag(arg, argWords[index + 1], FISH_INIT_COMMAND_FLAGS, FISH_COMMAND_FLAGS);
        if (initMatch !== undefined) {
          if (initMatch.text === undefined) {
            return options.onUnread?.('a fish init-command option with no command text');
          }
          const extracted = initMatch.text;
          const found = descend(name, depth, () => command(extracted.text, depth + 1, ctx.place.dir, extracted.built))
            ?? (hasActivePlaceholder(extracted.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
          if (found !== undefined) return found;
          index += initMatch.step;
          continue;
        }
        const cmdMatch = matchCommandFlag(arg, argWords[index + 1], FISH_COMMAND_FLAGS, FISH_INIT_COMMAND_FLAGS);
        if (cmdMatch !== undefined) {
          fishRanCommand = true;
          if (cmdMatch.text === undefined) {
            return options.onUnread?.('a fish command option with no command text');
          }
          const extracted = cmdMatch.text;
          const found = descend(name, depth, () => command(extracted.text, depth + 1, ctx.place.dir, extracted.built))
            ?? (hasActivePlaceholder(extracted.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
          if (found !== undefined) return found;
          index += cmdMatch.step;
          continue;
        }
      }
      if (arg.built) break;
      if (arg.text === '--' || arg.text === '-') { stdin ||= arg.text === '-'; index++; break; }
      if (SHELL_VALUE_OPTIONS.has(arg.text)) {
        const found = checkInitFile(argWords[index + 1]);
        if (found !== undefined) return found;
        index += 2;
        continue;
      }
      if (arg.text.startsWith('--')) {
        if (arg.text === '--version' || arg.text === '--help') return undefined;
        index++;
        continue;
      }
      if (/^[-+][A-Za-z]+$/.test(arg.text)) {
        if (arg.text.startsWith('-') && arg.text.includes('c')) commandString = true;
        if (arg.text.startsWith('-') && arg.text.includes('s')) stdin = true;
        // `-o pipefail`, `+O extglob`, `-oc errexit`, `-Oec extglob`: each `o`/`O` consumes one option-name word.
        index += 1 + (arg.text.match(/[oO]/g)?.length ?? 0);
        continue;
      }
      break;
    }
    const operand = argWords[index];
    if (commandString) {
      if (operand === undefined) {
        return inputArgs ? options.onUnread?.('a command a shell -c receives from standard input') : undefined;
      }
      return descend(name, depth, () => command(operand.text, depth + 1, ctx.place.dir, operand.built))
        ?? (hasActivePlaceholder(operand.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
    }
    if (fishRanCommand && !stdin) return undefined;
    if (stdin || operand === undefined) {
      // No script named: the shell reads its commands from standard input.
      if (ctx.input !== undefined && !ctx.input.built) return script(ctx.input.text, depth, ctx.place, false, true);
      return options.onUnread?.('commands a shell reads from its standard input');
    }
    return operand.built ? builtScript(operand.text) : script(operand.text, depth, ctx.place, false, true);
  };

  /** A script whose path is built when the command runs: what it runs cannot be known when the call is judged. */
  const builtScript = (path: string): T | undefined =>
    options.readScripts === false ? undefined : options.onUnread?.(`the script ${path}, whose path is built when the command runs`);

  const program = (word: ShellWord, argWords: readonly ShellWord[], inputArgs: boolean, depth: number, ctx: RunContext): T | undefined => {
    const name = baseName(word.text);
    // Inside text built when the command runs, a built program is whatever the variable holds: unknown content.
    if (word.built && ctx.place.built) return options.onUnread?.(BUILT_COMMAND);
    const found = visit({
      name, built: word.built, args: argWords.map((arg) => arg.text),
      staticArgs: argWords.filter((arg) => !arg.built).map((arg) => arg.text),
      builtArgs: argWords.some((arg) => arg.built), inputArgs,
    });
    if (found !== undefined) return found;
    if (word.built) {
      return hasActivePlaceholder(word.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined;
    }
    if (name === 'cd' || name === 'pushd') {
      ctx.place.dir = ctx.piped ? undefined : movedTo(name, argWords, ctx.place.dir);
      return undefined;
    }
    if (name === 'popd') {
      ctx.place.dir = undefined;
      return undefined;
    }
    if (name === 'find') {
      for (let at = 0; at < argWords.length; at += 1) {
        const cur = argWords[at]!;
        if (!cur.built && cur.text === '-fprintf') {
          at += 2;
          continue;
        }
        if (!cur.built && isFindSingleValuePredicate(cur.text)) {
          at += 1;
          continue;
        }
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(cur.text)) continue;
        const end = argWords.findIndex(
          (arg, pos) => pos > at && !arg.built && (
            arg.text === ';'
            || (arg.text === '+' && pos > at + 1 && !argWords[pos - 1]!.built && argWords[pos - 1]!.text === '{}')
          ),
        );
        const clause = argWords.slice(at + 1, end < 0 ? undefined : end);
        if (clause.length > 0) {
          // `{}` is filled at run time by `find`, so a placeholder in command or wrapper-target position is built.
          const markedClause: ShellWord[] = clause.map((arg) =>
            arg.text.includes('{}') ? { text: arg.text, built: true } : arg,
          );
          const findCtx = withPlaceholder({ place: ctx.place, piped: true, input: undefined, placeholders: ctx.placeholders }, '{}');
          const foundExec = descend(name, depth, () => words(markedClause, depth + 1, true, findCtx));
          if (foundExec !== undefined) return foundExec;
        }
        if (end >= 0) at = end;
        else break;
      }
    }
    if (name === 'trap') {
      let optIndex = 0;
      let queryOnly = false;
      while (optIndex < argWords.length) {
        const arg = argWords[optIndex]!;
        if (arg.built) break;
        if (arg.text === '--') {
          optIndex += 1;
          break;
        }
        if (arg.text === '-l' || arg.text === '-p' || /^-[lp]+$/.test(arg.text)) {
          queryOnly = true;
          optIndex += 1;
          continue;
        }
        break;
      }
      if (queryOnly) return undefined;
      const operands = argWords.slice(optIndex);
      if (operands.length === 0) return undefined;
      if (operands.length === 1) {
        const only = operands[0]!;
        if (!only.built) return undefined;
        return descend(name, depth, () => command(only.text, depth + 1, ctx.place.dir, true))
          ?? (hasActivePlaceholder(only.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      }
      const action = operands[0]!;
      if (!action.built && (action.text === '-' || action.text === '' || /^\d+$/.test(action.text))) {
        return undefined;
      }
      return descend(name, depth, () => command(action.text, depth + 1, ctx.place.dir, action.built))
        ?? (hasActivePlaceholder(action.text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
    }
    if (name === 'eval') {
      const evalArgs = argWords[0] !== undefined && !argWords[0].built && argWords[0].text === '--'
        ? argWords.slice(1)
        : argWords;
      if (evalArgs.length === 0) {
        return inputArgs ? options.onUnread?.('a command eval receives from standard input') : undefined;
      }
      const text = evalArgs.map((arg) => arg.text).join(' ');
      if (!evalArgs.some((arg) => arg.built)) {
        return descend(name, depth, () => commandIn(text, depth + 1, ctx.place))
          ?? (hasActivePlaceholder(text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      }
      // Built text runs in this shell too, so where its `cd` leaves the shell cannot be followed after it.
      const found = descend(name, depth, () => commandIn(text, depth + 1, { dir: ctx.place.dir, groups: [], built: true, caseDepth: 0, pendingCaseIn: false }))
        ?? (hasActivePlaceholder(text, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      ctx.place.dir = undefined;
      return found;
    }
    if (name === 'alias') {
      // `alias a='...' b='...'` may define multiple commands; walk every definition and fail closed on built definitions.
      let afterOptions = false;
      for (const arg of argWords) {
        if (!afterOptions && !arg.built) {
          if (arg.text === '--') {
            afterOptions = true;
            continue;
          }
          if (arg.text === '-p' || /^-[p]+$/.test(arg.text)) {
            continue;
          }
        }
        afterOptions = true;
        const eq = arg.text.indexOf('=');
        if (arg.built) {
          const val = eq > 0 ? arg.text.slice(eq + 1) : arg.text;
          const found = descend(name, depth, () => command(val, depth + 1, ctx.place.dir, true))
            ?? (hasActivePlaceholder(val, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
          if (found !== undefined) return found;
          continue;
        }
        if (eq > 0) {
          const val = arg.text.slice(eq + 1);
          const found = descend(name, depth, () => command(val, depth + 1, ctx.place.dir))
            ?? (hasActivePlaceholder(val, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
          if (found !== undefined) return found;
        }
      }
      return undefined;
    }
    if (name === 'source' || name === '.') {
      const file = argWords[0] !== undefined && !argWords[0].built && argWords[0].text === '--'
        ? argWords[1]
        : argWords[0];
      if (file === undefined) return undefined;
      return file.built ? builtScript(file.text) : script(file.text, depth, ctx.place, true, true);
    }
    if (SHELLS.has(name)) return shell(name, argWords, depth, ctx, inputArgs);
    if (name === 'bunx') {
      const scanned = scanBunOptions(argWords, ctx.place.dir, BUNX_EXTRA_VALUE_FLAGS);
      const tail = argWords.slice(scanned.index);
      if (tail.length === 0) {
        return inputArgs ? options.onUnread?.('a command bunx receives from standard input') : undefined;
      }
      const nextCtx: RunContext = {
        place: { dir: scanned.dir, groups: [], built: ctx.place.built, caseDepth: 0, pendingCaseIn: false },
        piped: ctx.piped,
        input: undefined,
        placeholders: ctx.placeholders,
      };
      return descend(name, depth, () => words(tail, depth + 1, inputArgs, nextCtx));
    }
    if (name === 'bun') {
      const beforeVerb = scanBunOptions(argWords, ctx.place.dir);
      const verbWord = argWords[beforeVerb.index];
      if (verbWord !== undefined && !verbWord.built) {
        const verb = verbWord.text;
        const afterVerb = argWords.slice(beforeVerb.index + 1);
        if (verb === 'exec') {
          const afterExec = scanBunOptions(afterVerb, beforeVerb.dir);
          const tail = afterVerb.slice(afterExec.index);
          if (tail.length === 0) {
            return inputArgs ? options.onUnread?.('a command bun exec receives from standard input') : undefined;
          }
          const joined = tail.map((w) => w.text).join(' ');
          const anyBuilt = tail.some((w) => w.built);
          return descend(name, depth, () => command(joined, depth + 1, afterExec.dir, anyBuilt, inputArgs))
            ?? (hasActivePlaceholder(joined, ctx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
        }
        if (verb === 'x') {
          const afterX = scanBunOptions(afterVerb, beforeVerb.dir, BUNX_EXTRA_VALUE_FLAGS);
          const tail = afterVerb.slice(afterX.index);
          if (tail.length === 0) {
            return inputArgs ? options.onUnread?.('a command bun x receives from standard input') : undefined;
          }
          const nextCtx: RunContext = {
            place: { dir: afterX.dir, groups: [], built: ctx.place.built, caseDepth: 0, pendingCaseIn: false },
            piped: ctx.piped,
            input: undefined,
            placeholders: ctx.placeholders,
          };
          return descend(name, depth, () => words(tail, depth + 1, inputArgs, nextCtx));
        }
        if (verb === 'run') {
          const afterRun = scanBunOptions(afterVerb, beforeVerb.dir);
          const tail = afterVerb.slice(afterRun.index);
          if (tail.length === 0) {
            return inputArgs ? options.onUnread?.('a command bun run receives from standard input') : undefined;
          }
          const target = tail[0]!;
          if (!target.built && /\.[cm]?[jt]sx?$/.test(target.text)) {
            return undefined;
          }
          const nextCtx: RunContext = {
            place: { dir: afterRun.dir, groups: [], built: ctx.place.built, caseDepth: 0, pendingCaseIn: false },
            piped: ctx.piped,
            input: undefined,
            placeholders: ctx.placeholders,
          };
          return descend(name, depth, () => words(tail, depth + 1, inputArgs, nextCtx));
        }
      }
      return undefined;
    }
    // A program named by a path may be a script the model wrote: read what it runs.
    return word.text.includes('/') ? script(word.text, depth, ctx.place) : undefined;
  };

  /** A command's words: past assignments, shell keywords and wrappers to the program they run. */
  const words = (list: readonly ShellWord[], depth: number, inputArgsAtStart: boolean, ctx: RunContext): T | undefined => {
    // If an outer subshell group `( ...` opened in an earlier segment closes mid-segment (`rm ) then ...`),
    // walk the command before `)`, close the group, and continue walking any trailing tokens separately.
    if (ctx.place.groups.length > 0) {
      const closePos = findUnmatchedSubshellClose(list, 0);
      if (closePos >= 0) {
        const beforeClose = list.slice(0, closePos);
        let found: T | undefined;
        try {
          if (beforeClose.length > 0) {
            found = words(beforeClose, depth, inputArgsAtStart, ctx);
          }
        } finally {
          popSubshellGroup(ctx.place);
        }
        if (found !== undefined) return found;
        const afterClose = list.slice(closePos + 1);
        return afterClose.length > 0 ? words(afterClose, depth, inputArgsAtStart, ctx) : undefined;
      }
    }
    let index = 0;
    let inputArgs = inputArgsAtStart;
    let activeCtx = ctx;
    let consumedWrapper: string | undefined;
    let sawCompoundKeyword = false;
    let sawCasePattern = false;
    const failClosedInputWrapper = (wrapper: string): T | undefined =>
      visit({
        name: wrapper,
        built: true,
        args: [],
        staticArgs: [],
        builtArgs: true,
        inputArgs: true,
      }) ?? options.onUnread?.(`a command ${wrapper} receives from standard input`);
    const enterCaseAfterIn = (inIdx: number): { readonly action: 'continue'; readonly nextIndex: number } | { readonly action: 'return'; readonly result: T | undefined } => {
      activeCtx.place.caseDepth++;
      let patIdx = -1;
      let closeAt = -1;
      let closedByEsac = -1;
      for (let pos = inIdx + 1; pos < list.length; pos++) {
        const entry = list[pos]!;
        if (pos === inIdx + 1 && isUnquotedShellWord(entry, 'esac') && !isUnquotedShellWord(list[pos + 1], ')')) {
          closedByEsac = pos;
          break;
        }
        const source = entry.raw ?? entry.text;
        const foundClose = findUnquotedCaseCloseParen(source);
        if (foundClose >= 0) {
          patIdx = pos;
          closeAt = foundClose;
          break;
        }
      }
      if (closedByEsac >= 0) {
        if (activeCtx.place.caseDepth > 0) activeCtx.place.caseDepth--;
        return { action: 'continue', nextIndex: closedByEsac + 1 };
      }
      if (patIdx < 0) return { action: 'return', result: undefined };
      sawCasePattern = true;
      const patEntry = list[patIdx]!;
      const source = patEntry.raw ?? patEntry.text;
      const tailRaw = source.slice(closeAt + 1);
      if (tailRaw.length > 0) {
        const tailWord: ShellWord = patEntry.raw !== undefined
          ? { text: shellWord(tailRaw), built: expandsAtRun(tailRaw), raw: tailRaw }
          : { text: tailRaw, built: patEntry.built };
        return { action: 'return', result: words([tailWord, ...list.slice(patIdx + 1)], depth, inputArgs, activeCtx) };
      }
      return { action: 'continue', nextIndex: patIdx + 1 };
    };
    while (index < list.length) {
      if (activeCtx.place.pendingCaseIn) {
        activeCtx.place.pendingCaseIn = false;
        if (isUnquotedShellWord(list[index], 'in')) {
          const outcome = enterCaseAfterIn(index);
          if (outcome.action === 'return') return outcome.result;
          index = outcome.nextIndex;
          continue;
        }
      }
      const canMatchCasePattern = activeCtx.place.caseDepth > 0
        && activeCtx.place.groups.length === 0
        && !sawCompoundKeyword
        && !sawCasePattern;
      if (
        canMatchCasePattern
        && isUnquotedShellWord(list[index], '(')
        && isUnquotedShellWord(list[index + 2], ')')
        && index + 3 < list.length
        && !isUnquotedContinuationOrClosingKeyword(list[index + 3])
      ) {
        sawCasePattern = true;
        index += 3;
        continue;
      }
      if (
        canMatchCasePattern
        && isUnquotedShellWord(list[index + 1], ')')
        && !isUnquotedContinuationOrClosingKeyword(list[index + 2])
      ) {
        sawCasePattern = true;
        index += 2;
        continue;
      }
      while (index < list.length && isEnvAssignmentToken(list[index]!.raw ?? list[index]!.text)) index++;
      const word = list[index];
      if (word === undefined) return inputArgs && consumedWrapper !== undefined ? failClosedInputWrapper(consumedWrapper) : undefined;
      if (!word.built) {
        if (LEADING_KEYWORDS.has(word.text) && (word.raw === undefined || word.raw === word.text)) {
          sawCompoundKeyword = true;
          index++;
          continue;
        }
        if (word.text === 'function' && (word.raw === undefined || word.raw === 'function')) {
          sawCompoundKeyword = true;
          index += 2;
          if (isUnquotedShellWord(list[index], '()')) {
            index += 1;
          } else if (isUnquotedShellWord(list[index], '(') && isUnquotedShellWord(list[index + 1], ')')) {
            index += 2;
          }
          continue;
        }
        if (word.text === 'coproc' && (word.raw === undefined || word.raw === 'coproc')) {
          sawCompoundKeyword = true;
          index += 1;
          const maybeName = list[index];
          if (
            maybeName !== undefined
            && !maybeName.built
            && /^[A-Za-z_][A-Za-z0-9_]*$/.test(maybeName.text)
            && isCoprocCompoundWord(list[index + 1])
          ) {
            index += 1;
          }
          continue;
        }
        if (word.text === 'case' && (word.raw === undefined || word.raw === 'case')) {
          // Single-line `case <word> in <pat>) <cmd>` or multi-line `case <word>\nin\n  <pat>) <cmd>`:
          // track active `case` nesting across segments and advance past the unquoted pattern terminator `)`.
          const inIdx = list.findIndex((entry, pos) => pos > index + 1 && !entry.built && entry.text === 'in' && (entry.raw === undefined || entry.raw === 'in'));
          if (inIdx < 0) {
            activeCtx.place.pendingCaseIn = true;
            return undefined;
          }
          const outcome = enterCaseAfterIn(inIdx);
          if (outcome.action === 'return') return outcome.result;
          index = outcome.nextIndex;
          continue;
        }
        if (
          CLOSING_KEYWORDS.has(word.text)
          && (word.raw === undefined || word.raw === word.text)
          && !(
            word.text === 'esac'
            && activeCtx.place.caseDepth > 0
            && activeCtx.place.groups.length === 0
            && !sawCompoundKeyword
            && !sawCasePattern
            && isUnquotedShellWord(list[index + 1], ')')
          )
        ) {
          if (word.text === 'esac' && activeCtx.place.caseDepth > 0) {
            activeCtx.place.caseDepth--;
          }
          index++;
          continue;
        }
        if (HEADER_KEYWORDS.has(word.text) && (word.raw === undefined || word.raw === word.text)) {
          const maybeArith = list[index + 1];
          const arithSource = maybeArith?.raw ?? maybeArith?.text;
          const isArithFor =
            word.text === 'for'
            && arithSource !== undefined
            && arithSource.startsWith('((')
            && arithSource.endsWith('))')
            && findArithmeticParenClose(arithSource, 0) === arithSource.length - 1;
          if (isArithFor && arithSource !== undefined) {
            const scannedArith = scanShellSubstitutions(arithSource.slice(2, -2), true);
            for (const inner of scannedArith.substitutions) {
              const foundSub = descend('$(...)', depth, () => command(inner, depth + 1, activeCtx.place.dir));
              if (foundSub !== undefined) return foundSub;
            }
            if (scannedArith.unclosed) {
              return options.onUnread?.('a command substitution whose closing delimiter could not be read');
            }
          }
          const bodyIdx = list.findIndex((entry, pos) =>
            pos > index && (isUnquotedShellWord(entry, 'do') || (isArithFor && isUnquotedShellWord(entry, '{'))),
          );
          if (bodyIdx >= 0) {
            sawCompoundKeyword = true;
            index = bodyIdx + 1;
            continue;
          }
          return undefined;
        }
        if (isUnquotedShellWord(word, '[[')) {
          const closeIdx = list.findIndex((entry, pos) => pos > index && isUnquotedShellWord(entry, ']]'));
          if (closeIdx >= 0) {
            index = closeIdx + 1;
            continue;
          }
          return undefined;
        }
      }
      // On POSIX `dash`/`ash`/BSD `sh`, `(( ... ))` at command position is a nested subshell `( ( ... ) )`.
      // Re-parse its inner text so nested commands (`((rm -rf foo))`, `((git push --force))`) are walked in full,
      // and continue walking any trailing tokens (`then ...`, `do ...`) when the inner text yields no match.
      if (
        word.raw !== undefined
        && word.raw.startsWith('((')
        && word.raw.endsWith('))')
        && findArithmeticParenClose(word.raw, 0) === word.raw.length - 1
      ) {
        const inner = word.raw.slice(2, -2);
        const scannedArith = scanShellSubstitutions(inner, true);
        for (const sub of scannedArith.substitutions) {
          const foundSub = descend('$(...)', depth, () => command(sub, depth + 1, activeCtx.place.dir));
          if (foundSub !== undefined) return foundSub;
        }
        if (scannedArith.unclosed) {
          return options.onUnread?.('a command substitution whose closing delimiter could not be read');
        }
        const foundArith = descend('((...))', depth, () => command(inner, depth + 1, activeCtx.place.dir));
        if (foundArith !== undefined) return foundArith;
        if (index + 1 < list.length) {
          index++;
          continue;
        }
        return undefined;
      }
      // POSIX function header (`f () { ... }`, `f() { ... }`, `f ( ) ( ... )`).
      if (isUnquotedShellWord(list[index + 1], '()')) {
        sawCompoundKeyword = true;
        index += 2;
        continue;
      }
      if (isUnquotedShellWord(list[index + 1], '(') && isUnquotedShellWord(list[index + 2], ')')) {
        sawCompoundKeyword = true;
        index += 3;
        continue;
      }
      // Split multi-line `case` branch (`(pat) cmd` or `pat) cmd`) was handled before compound keywords above;
      // recompute `canMatchCasePattern` here for attached `pat)cmd` words below.
      const canMatchCasePatternAfter = activeCtx.place.caseDepth > 0
        && activeCtx.place.groups.length === 0
        && !sawCompoundKeyword
        && !sawCasePattern;
      // Subshell `(...)`: split at the matching unquoted `)` so commands inside `(...)` and commands
      // following `)` (`then ...`, `do ...`, etc.) are both walked separately.
      if (isUnquotedShellWord(word, '(') && !isUnquotedShellWord(list[index + 1], ')')) {
        const closeIdx = findMatchingSubshellClose(list, index);
        if (closeIdx >= 0) {
          const innerSlice = list.slice(index + 1, closeIdx);
          pushSubshellGroup(activeCtx.place);
          let foundSubshell: T | undefined;
          try {
            if (innerSlice.length > 0) {
              foundSubshell = descend('(...)', depth, () => words(innerSlice, depth + 1, inputArgs, activeCtx));
            }
          } finally {
            popSubshellGroup(activeCtx.place);
          }
          if (foundSubshell !== undefined) return foundSubshell;
          if (closeIdx + 1 < list.length) {
            index = closeIdx + 1;
            continue;
          }
          return undefined;
        }
        // Unclosed subshell spanning across `;` into a subsequent segment (`if (true; rm) ...`).
        pushSubshellGroup(activeCtx.place);
        sawCompoundKeyword = true;
        index += 1;
        continue;
      }
      // Attached subshell `(...` (when tokens were not pre-split on `(`).
      if (!word.built && word.text !== '()' && word.text.startsWith('(') && (word.raw === undefined || word.raw.startsWith('('))) {
        const slice = list.slice(index);
        const { list: ungrouped, closes } = ungroup(slice, activeCtx.place);
        if (ungrouped.length !== slice.length || ungrouped[0] !== word) {
          try {
            return descend('(...)', depth, () => words(ungrouped, depth + 1, inputArgs, activeCtx));
          } finally {
            for (let closed = 0; closed < closes; closed++) {
              popSubshellGroup(activeCtx.place);
            }
          }
        }
      }
      // Standalone multi-line `case` branch (`x)cmd`, `(x)cmd`, `$X) cmd`) or attached function header (`f() {`, `f(){`).
      const rawWord = word.raw ?? (word.built ? undefined : word.text);
      const closeParen = rawWord !== undefined ? findUnquotedCaseCloseParen(rawWord) : -1;
      if (closeParen >= 0 && (word.raw !== undefined || !word.text.includes('/'))) {
        const isAttachedFuncHeader = closeParen > 0 && rawWord![closeParen - 1] === '(';
        const isStrayCloseParen = isUnquotedShellWord(word, ')');
        if (isAttachedFuncHeader || isStrayCloseParen || canMatchCasePatternAfter) {
          if (isAttachedFuncHeader) sawCompoundKeyword = true;
          else if (canMatchCasePatternAfter && !isStrayCloseParen) sawCasePattern = true;
          const tailRaw = rawWord!.slice(closeParen + 1);
          if (tailRaw.length > 0) {
            const tailWord: ShellWord = word.raw !== undefined
              ? { text: shellWord(tailRaw), built: expandsAtRun(tailRaw), raw: tailRaw }
              : { text: tailRaw, built: word.built };
            return words([tailWord, ...list.slice(index + 1)], depth, inputArgs, activeCtx);
          }
          index++;
          continue;
        }
      }
      const spec = word.built ? undefined : WRAPPERS.get(baseName(word.text));
      if (spec === undefined) return program(word, list.slice(index + 1), inputArgs, depth, activeCtx);
      const wrapperName = baseName(word.text);
      const inputArgsBefore = inputArgs;
      if (spec.inputArgs) inputArgs = true;
      else consumedWrapper = wrapperName;
      const runCommandFlag = (matched: { readonly text: ShellWord | undefined; readonly step: number }, atIndex: number): T | undefined => {
        const extracted = matched.text;
        if (extracted === undefined) {
          return options.onUnread?.(`a ${wrapperName} command flag with no command text`);
        }
        if (wrapperName === 'env') {
          if (hasActivePlaceholder(extracted.text, activeCtx.placeholders)) {
            return options.onUnread?.(BUILT_COMMAND);
          }
          if (!extracted.built && extracted.text.trim() === '') {
            return options.onUnread?.('an env -S command with empty split-string');
          }
          const split = splitEnvSplitString(extracted.text);
          if (split.dynamic) {
            return options.onUnread?.('an env -S split-string containing variable expansion');
          }
          if (split.unclosed) {
            return options.onUnread?.('an env -S split-string with an unclosed quote');
          }
          const splitWords: ShellWord[] = extracted.built
            ? split.words.map((w) => (w.built || /[$`]/.test(w.text) ? { text: w.text, built: true } : w))
            : [...split.words];
          const trailing = list.slice(atIndex + matched.step);
          const envWords: ShellWord[] = [{ text: 'env', built: false }, ...splitWords, ...trailing];
          const nextCtx: RunContext = extracted.built
            ? { ...activeCtx, place: { ...activeCtx.place, built: true } }
            : activeCtx;
          return descend(wrapperName, depth, () => words(envWords, depth + 1, inputArgs, nextCtx));
        }
        return descend(wrapperName, depth, () => command(extracted.text, depth + 1, activeCtx.place.dir, extracted.built, inputArgs))
          ?? (hasActivePlaceholder(extracted.text, activeCtx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      };
      if (wrapperName === 'watch') {
        index++;
        let execDirect = false;
        while (index < list.length) {
          const next = list[index]!;
          if (next.built) break;
          if (next.text === '--') { index++; break; }
          if (!next.text.startsWith('-')) break;
          if (next.text === '-x' || next.text === '--exec') {
            execDirect = true;
            index++;
            continue;
          }
          if (spec.valueFlags && hasShortBoolFlag(next.text, 'x', spec.valueFlags)) {
            execDirect = true;
          }
          if (spec.valueFlags && consumesNextValueFlag(next.text, spec.valueFlags)) {
            index += 2;
            continue;
          }
          index++;
        }
        if (index >= list.length) {
          return inputArgs ? failClosedInputWrapper('watch') : undefined;
        }
        if (execDirect) continue;
        const cmdWords = list.slice(index);
        const joined = cmdWords.map((w) => w.text).join(' ');
        const anyBuilt = cmdWords.some((w) => w.built);
        return descend('watch', depth, () => command(joined, depth + 1, activeCtx.place.dir, anyBuilt, inputArgs))
          ?? (hasActivePlaceholder(joined, activeCtx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      }
      if (wrapperName === 'xargs') {
        index++;
        let replaceToken: string | undefined;
        while (index < list.length) {
          const next = list[index]!;
          if (next.built) break;
          if (next.text === '--') { index++; break; }
          if (!next.text.startsWith('-')) break;
          if (next.text === '-I' || next.text === '--replace') {
            if (next.text === '-I') {
              replaceToken = list[index + 1]?.text;
              index += 2;
            } else {
              replaceToken = '{}';
              index += 1;
            }
            continue;
          }
          if (next.text.startsWith('--replace=')) {
            replaceToken = next.text.slice('--replace='.length) || '{}';
            index += 1;
            continue;
          }
          const shortFlag = parseXargsShortFlag(next.text, list[index + 1]?.text);
          if (shortFlag !== undefined) {
            if (shortFlag.replaceToken !== undefined) {
              replaceToken = shortFlag.replaceToken;
            }
            index += shortFlag.step;
            continue;
          }
          if (spec.valueFlags && consumesNextValueFlag(next.text, spec.valueFlags)) {
            index += 2;
            continue;
          }
          index += 1;
        }
        if (index >= list.length) {
          return inputArgsBefore ? failClosedInputWrapper('xargs') : undefined;
        }
        if (replaceToken !== undefined && replaceToken.length > 0) {
          const markedTail = list.slice(index).map((w) =>
            w.text.includes(replaceToken!) ? { text: w.text, built: true } : w,
          );
          return descend('xargs', depth, () => words(markedTail, depth + 1, true, withPlaceholder(activeCtx, replaceToken!)));
        }
        continue;
      }
      if (wrapperName === 'parallel') {
        const rawArgs = list.slice(index + 1);
        const opaqueParallel = (what: string): T | undefined =>
          visit({
            name: 'parallel',
            built: true,
            args: rawArgs.map((arg) => arg.text),
            staticArgs: rawArgs.filter((arg) => !arg.built).map((arg) => arg.text),
            builtArgs: true,
            inputArgs: true,
          }) ?? options.onUnread?.(what);
        index++;
        let sawDoubleDash = false;
        let replaceToken: string | undefined;
        while (index < list.length) {
          const next = list[index]!;
          if (next.built) break;
          if (next.text === '--') { sawDoubleDash = true; index++; break; }
          const parsedOpt = matchParallelOption(next.text, list[index + 1]?.text);
          if (parsedOpt !== undefined) {
            if (parsedOpt.kind === 'opaque') return opaqueParallel(parsedOpt.reason);
            if (parsedOpt.kind === 'replace') {
              if (parsedOpt.step === 2 && list[index + 1]?.built) {
                return opaqueParallel('commands parallel runs with a dynamic replacement token');
              }
              replaceToken = parsedOpt.value;
              index += parsedOpt.step;
              continue;
            }
            index += parsedOpt.step;
            continue;
          }
          if (next.text.startsWith('-')) { index++; continue; }
          break;
        }
        if (list.slice(index).some((w) => !w.built && (w.text === '::::' || w.text === '::::+'))) {
          return opaqueParallel('commands parallel reads from an argument file');
        }
        const sepAt = list.findIndex((w, pos) => pos >= index && !w.built && (w.text === ':::' || w.text === ':::+'));
        const cmdWords = sepAt >= 0 ? list.slice(index, sepAt) : list.slice(index);
        const expandedGroups = sepAt >= 0
          ? expandParallelInputGroups(
              list.slice(sepAt),
              (w) => (!w.built && (w.text === ':::' || w.text === ':::+' ) ? w.text : undefined),
            )
          : undefined;
        if (cmdWords.length === 0 || cmdWords.every((w) => !w.built && w.text.trim() === '')) {
          if (sepAt >= 0) {
            if (expandedGroups === undefined) {
              return opaqueParallel('commands parallel runs with empty or too many argument combinations');
            }
            for (const combo of expandedGroups.combinations) {
              const joined = combo.map((w) => w.text).join(' ');
              const anyBuilt = combo.some((w) => w.built);
              const found = descend('parallel', depth, () => command(joined, depth + 1, activeCtx.place.dir, anyBuilt, true));
              if (found !== undefined) return found;
            }
            return undefined;
          }
          return opaqueParallel('commands parallel reads from standard input');
        }
        if (sawDoubleDash && sepAt < 0) {
          for (const entry of cmdWords) {
            const found = descend('parallel', depth, () => command(entry.text, depth + 1, activeCtx.place.dir, entry.built, true));
            if (found !== undefined) return found;
          }
          return undefined;
        }
        if (cmdWords.some((w) => w.text.includes('{='))) {
          return opaqueParallel('a parallel command carrying an inline Perl expression');
        }
        const template = cmdWords.map((w) => w.text).join(' ');
        const templateBuilt = cmdWords.some((w) => w.built);
        const hasPlaceholder = cmdWords.some((w) => /\{[^}]*\}/.test(w.text) || (replaceToken !== undefined && replaceToken.length > 0 && w.text.includes(replaceToken)));
        if (sepAt >= 0) {
          if (expandedGroups === undefined) {
            return opaqueParallel('commands parallel runs with empty or too many argument combinations');
          }
          for (const combo of expandedGroups.combinations) {
            const comboBuilt = combo.some((w) => w.built);
            const substituted = hasPlaceholder
              ? substituteParallelTemplate(template, combo, replaceToken)
              : `${template} ${combo.map((w) => w.text).join(' ')}`;
            if (substituted === undefined) {
              return opaqueParallel('a parallel command carrying an unreadable placeholder');
            }
            const found = descend('parallel', depth, () => command(substituted, depth + 1, activeCtx.place.dir, templateBuilt || comboBuilt, true));
            if (found !== undefined) return found;
          }
          for (const group of expandedGroups.groups) {
            for (const payload of group) {
              const payloadFound = descend('parallel', depth, () => command(payload.text, depth + 1, activeCtx.place.dir, payload.built, true));
              if (payloadFound !== undefined) return payloadFound;
            }
          }
          return undefined;
        }
        if (hasPlaceholder) {
          return opaqueParallel('a parallel command whose placeholder is filled from standard input');
        }
        if (cmdWords.some((w) => /\s/.test(w.text))) {
          return descend('parallel', depth, () => command(template, depth + 1, activeCtx.place.dir, templateBuilt, true));
        }
        return descend('parallel', depth, () => words(cmdWords, depth + 1, true, activeCtx));
      }
      let positionals = spec.positionals ?? 0;
      let positionalPattern = spec.positionalPattern;
      let sudoShellMode = false;
      index++;
      while (index < list.length) {
        const next = list[index]!;
        if (next.text === '--' && !next.built) {
          index++;
          if (wrapperName === 'env') {
            while (index < list.length && list[index]!.text.indexOf('=') > 0) {
              index++;
            }
          } else if (wrapperName === 'flock' && positionals > 0 && index < list.length) {
            positionals--;
            index++;
            const afterLock = list[index];
            if (afterLock !== undefined && !afterLock.built && spec.commandFlags) {
              const matched = matchCommandFlag(afterLock, list[index + 1], spec.commandFlags, spec.valueFlags);
              if (matched !== undefined) return runCommandFlag(matched, index);
            }
          } else {
            while (positionals > 0 && index < list.length) {
              const afterDash = list[index]!;
              if (positionalPattern !== undefined && (afterDash.built || !positionalPattern.test(afterDash.text))) {
                break;
              }
              positionals--;
              index++;
            }
          }
          break;
        }
        if (spec.commandFlags && !next.built) {
          const matched = matchCommandFlag(next, list[index + 1], spec.commandFlags, spec.valueFlags);
          if (matched !== undefined) return runCommandFlag(matched, index);
        }
        if (wrapperName === 'taskset' && !next.built) {
          if (next.text === '--cpu-list' || hasShortBoolFlag(next.text, 'c', new Set())) {
            positionalPattern = /^[0-9,:-]+$/;
          }
        }
        if (wrapperName === 'sudo' && !next.built) {
          if (
            next.text === '-s'
            || next.text === '--shell'
            || next.text === '-i'
            || next.text === '--login'
            || (spec.valueFlags !== undefined && (hasShortBoolFlag(next.text, 's', spec.valueFlags) || hasShortBoolFlag(next.text, 'i', spec.valueFlags)))
          ) {
            sudoShellMode = true;
          }
        }
        if ((wrapperName === 'env' || wrapperName === 'sudo') && !next.built && spec.valueFlags) {
          const chdirMatch = matchChdirFlag(next, list[index + 1], wrapperName === 'env' ? 'C' : 'D', spec.valueFlags);
          if (chdirMatch !== undefined) {
            index += chdirMatch.step;
            const targetDir = chdirMatch.dir;
            if (targetDir === undefined || targetDir.built || targetDir.text.trim() === '') {
              activeCtx = { ...activeCtx, place: { ...activeCtx.place, dir: undefined } };
            } else {
              const resolved = resolvedPath(targetDir.text, activeCtx.place.dir);
              activeCtx = { ...activeCtx, place: { ...activeCtx.place, dir: resolved } };
            }
            continue;
          }
        }
        if (wrapperName === 'env' && next.built && activeCtx.place.built) {
          return options.onUnread?.(BUILT_COMMAND);
        }
        if (spec.valueFlags && consumesNextValueFlag(next.text, spec.valueFlags)) { index += 2; continue; }
        if (
          next.text.startsWith('-')
          || isEnvAssignmentToken(next.raw ?? next.text)
          || (wrapperName === 'env' && next.text.indexOf('=') > 0)
        ) {
          index++;
          continue;
        }
        if (positionals > 0 && (positionalPattern === undefined || (!next.built && positionalPattern.test(next.text)))) {
          positionals--;
          index++;
          continue;
        }
        break;
      }
      if (wrapperName === 'sudo' && sudoShellMode) {
        const tail = list.slice(index);
        if (tail.length === 0) {
          return options.onUnread?.('a sudo shell session reading commands from standard input');
        }
        const joined = tail.map((w) => w.text).join(' ');
        const anyBuilt = tail.some((w) => w.built);
        return descend('sudo', depth, () => command(joined, depth + 1, activeCtx.place.dir, anyBuilt, inputArgs))
          ?? (hasActivePlaceholder(joined, activeCtx.placeholders) ? options.onUnread?.(BUILT_COMMAND) : undefined);
      }
      if (spec.runsRest === false) {
        return wrapperName === 'script'
          ? options.onUnread?.('a script session reading commands from standard input')
          : undefined;
      }
    }
    if (inputArgs && consumedWrapper !== undefined) {
      return failClosedInputWrapper(consumedWrapper);
    }
    return undefined;
  };

  const node = (parsed: CommandNode, depth: number, place: Place, piped: boolean, inputArgs = false): T | undefined => {
    const { words: raw, nested, unclosed, input } = wordsOf(parsed);
    for (const inner of nested) {
      const found = descend('$(...)', depth, () => command(inner, depth + 1, place.dir));
      if (found !== undefined) return found;
    }
    const { list, closes } = ungroup(raw, place);
    const found = words(list, depth, inputArgs, { place, piped, input });
    for (let closed = 0; closed < closes; closed++) popSubshellGroup(place);
    if (found !== undefined) return found;
    if (unclosed) return options.onUnread?.('a command substitution whose closing delimiter could not be read');
    return undefined;
  };

  /** The commands of a parsed text in the order the shell runs them, each from where the ones before it left the shell. */
  const tree = (parsed: ShellNode, depth: number, place: Place, piped: boolean, inputArgs = false): T | undefined => {
    switch (parsed.kind) {
      case 'command': return node(parsed, depth, place, piped, inputArgs);
      case 'pipe': return tree(parsed.left, depth, place, true, inputArgs) ?? tree(parsed.right, depth, place, true, inputArgs);
      case 'sequence': return tree(parsed.left, depth, place, piped, inputArgs) ?? tree(parsed.right, depth, place, piped, inputArgs);
      case 'subshell': {
        const scanned = scanShellSubstitutions(parsed.raw);
        for (const inner of scanned.substitutions) {
          const found = descend('$(...)', depth, () => command(inner, depth + 1, place.dir));
          if (found !== undefined) return found;
        }
        if (scanned.unclosed) {
          const unread = options.onUnread?.('a command substitution whose closing delimiter could not be read');
          if (unread !== undefined) return unread;
        }
        if (scanned.substitutions.length === 0 && parsed.inner) {
          const found = tree(parsed.inner, depth, place, true, inputArgs);
          if (found !== undefined) return found;
        }
        if (place.built) return options.onUnread?.(BUILT_COMMAND);
        return visit({
          name: baseName(parsed.raw),
          built: true,
          args: [],
          staticArgs: [],
          builtArgs: false,
          inputArgs,
        });
      }
    }
  };

  /** A command text run in the shell that `place` describes, so its `cd` carries on there. */
  const commandIn = (text: string, depth: number, place: Place, inputArgs = false): T | undefined => {
    let parsed: { readonly ast: ShellNode; readonly truncated: boolean };
    try { parsed = parseCommandASTBounded(text); }
    catch { return options.onCode?.(text); }
    const found = tree(parsed.ast, depth, place, false, inputArgs);
    if (found !== undefined) return found;
    if (parsed.truncated) return options.onUnread?.('the rest of a command too long to read');
    return undefined;
  };

  /** A command text run in a shell of its own, starting in `dir`; `built` when the text is built as the command runs. */
  const command = (text: string, depth: number, dir: string | undefined, built = false, inputArgs = false): T | undefined =>
    commandIn(text, depth, { dir, groups: [], built, caseDepth: 0, pendingCaseIn: false }, inputArgs);

  return {
    command: (text, cwd) => command(text, 0, entryDirectory(cwd, options.directory)),
    argv: (programName, args) => words([programName, ...args].map((text) => ({ text, built: false })), 0, false,
      { place: { dir: options.directory, groups: [], built: false, caseDepth: 0, pendingCaseIn: false }, piped: false, input: undefined }),
  };
}

/**
 * The directory a command with its own `cwd` runs in, resolved the way the
 * exec tool resolves it: an absolute one as it is, a relative one against the
 * call's directory (unknown when that is), none at all the call's directory.
 */
function entryDirectory(cwd: string | undefined, directory: string | undefined): string | undefined {
  if (cwd === undefined) return directory;
  if (isAbsolute(cwd)) return cwd;
  return directory === undefined ? undefined : resolve(directory, cwd);
}

/** The first answer `visit` gives for a program any of the commands runs, in one walk. */
export function walkCommands<T>(commands: readonly ShellCommandAt[], visit: ProgramVisitor<T>, options: CommandWalkOptions<T>): T | undefined {
  const walker = commandWalker(visit, options);
  for (const entry of commands) {
    const found = walker.command(entry.text, entry.cwd);
    if (found !== undefined) return found;
  }
  return undefined;
}
