import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  parseCommandASTBounded,
  type CommandNode,
  type ShellNode,
  type ShellRedirect,
} from './parser.ts';
import {
  findArithmeticParenClose,
  isEnvAssignmentToken,
  tokenizeShell,
  type ShellWord,
} from './tokenizer.ts';

/**
 * Unified Shell AST Command Walker lifted from `main@0793f5bee:platform/gate/command-walk.ts`.
 *
 * Shared by never-run rules, product-reach checks, send-recipient extraction, and Jev policy:
 * - Unwraps shell wrappers (`sudo`, `env` + `-S`, `xargs`, `timeout`, `setsid`, `flock` + `-c`,
 *   `watch`, `systemd-run`, `script -c`, `parallel` + `:::`/`:::+`, `busybox`, `nohup`, `nice`,
 *   `time`, `command`, `exec`, `taskset`, `chrt`, `ionice`, `stdbuf`, `strace`, `ltrace`, `doas`, `su`, `runuser`).
 * - Recurses into `sh -c`/`bash -c`/`zsh -c`/`dash -c`/`eval`, `$(...)`, backticks, `find -exec`/`-execdir`/`-ok`,
 *   `alias` definitions, subshells, brace groups, compound control structures, and function bodies.
 * - Tracks `cd`/`pushd` across sequential segments; resolves and inspects local shell scripts (<=256 KiB once per walk).
 * - Reports `tooDeep`, `onScriptTooLarge`, `onUnread` (missing/dynamic/stdin scripts or dynamic `-c "$CMD"`), and `onCode`.
 */

export const MAX_WALK_DEPTH = 10;
export const MAX_SCRIPT_BYTES = 256 * 1024;
export const MAX_PARALLEL_COMBINATIONS = 64;

export interface WalkedProgram {
  /** Normalized program basename (e.g. `rm`, `git`, `goodvibes`, `curl`). */
  readonly program: string;
  /** Raw unquoted program word (may include path prefix). */
  readonly rawProgram: string;
  /** True when the program word itself contains `$VAR` / `$(...)` / backticks. */
  readonly programBuilt: boolean;
  /** Unquoted arguments following the program. */
  readonly args: readonly string[];
  /** Raw `ShellWord` entries (including `built` flags) for the program + args. */
  readonly words: readonly ShellWord[];
  /** Redirections attached to this command node. */
  readonly redirects: readonly ShellRedirect[];
  /** Effective working directory at this point in the shell walk (`cd`/`pushd` tracked). */
  readonly cwd: string;
  /** Full reconstructed command text of this walked simple command. */
  readonly commandText: string;
}

export interface CommandWalkVisitor {
  onProgram?(prog: WalkedProgram): void;
  onCode?(info: { readonly language: string; readonly code: string; readonly path?: string | undefined }): void;
  onUnread?(reason: string): void;
  onScriptTooLarge?(path: string, bytes: number): void;
  onTooDeep?(reason: string): void;
}

export interface CommandWalkOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly readScripts?: boolean | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxScriptBytes?: number | undefined;
}

export interface CommandWalkSummary {
  readonly programs: readonly WalkedProgram[];
  readonly unreadReasons: readonly string[];
  readonly tooDeep: boolean;
  readonly scriptTooLarge: boolean;
  readonly reconstructedCommands: readonly string[];
}

interface WrapperSpec {
  readonly valueFlags?: ReadonlySet<string> | undefined;
  /** Short flags whose optional argument is attached-only (e.g. GNU `xargs -i`/`-e`/`-l`, `watch -d`): remainder of token is the value, not more clustered flags. */
  readonly attachedOptionalFlags?: ReadonlySet<string> | undefined;
  readonly commandFlags?: ReadonlySet<string> | undefined;
  readonly chdirFlags?: ReadonlySet<string> | undefined;
  readonly positionals?: number | undefined;
  readonly positionalPattern?: RegExp | undefined;
  readonly runsRest?: false | undefined;
  /** Runs its inner command in the current shell (so `cd`/`pushd`/`popd` mutate parent `state`). */
  readonly sameShell?: boolean | undefined;
  /** Bypasses shell function overrides when resolving the inner command (`command`, `builtin`). */
  readonly bypassFunctions?: boolean | undefined;
}

const flags = (...names: string[]): ReadonlySet<string> => new Set(names);

const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  sudo: {
    valueFlags: flags('-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-U', '--other-user'),
    chdirFlags: flags('-D', '--chdir'),
  },
  doas: {
    valueFlags: flags('-u', '-C'),
  },
  env: {
    valueFlags: flags('-u', '--unset', '-a', '--argv0'),
    commandFlags: flags('-S', '--split-string'),
    chdirFlags: flags('-C', '--chdir'),
  },
  nohup: {},
  nice: {
    valueFlags: flags('-n', '--adjustment'),
  },
  time: {
    valueFlags: flags('-f', '--format', '-o', '--output'),
    sameShell: true,
  },
  command: {
    sameShell: true,
    bypassFunctions: true,
  },
  builtin: {
    sameShell: true,
    bypassFunctions: true,
  },
  exec: {
    valueFlags: flags('-a'),
  },
  setsid: {},
  timeout: {
    valueFlags: flags('-k', '--kill-after', '-s', '--signal'),
    positionals: 1,
  },
  flock: {
    valueFlags: flags('-w', '--wait', '--timeout', '-E', '--conflict-exit-code'),
    commandFlags: flags('-c'),
    positionals: 1,
  },
  watch: {
    valueFlags: flags('-n', '--interval'),
    attachedOptionalFlags: flags('-d'),
  },
  'systemd-run': {
    valueFlags: flags('-p', '--property', '-u', '--unit', '-E', '--setenv', '--uid', '--gid', '--slice', '--description'),
    chdirFlags: flags('--working-directory'),
  },
  script: {
    commandFlags: flags('-c', '--command'),
    runsRest: false,
  },
  xargs: {
    valueFlags: flags('-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars'),
    attachedOptionalFlags: flags('-i', '-e', '-l'),
  },
  taskset: {
    valueFlags: flags('-c', '--cpu-list'),
    positionalPattern: /^(?:0x)?[0-9a-fA-F]+$/,
  },
  chrt: {
    positionalPattern: /^\d+$/,
  },
  ionice: {
    valueFlags: flags('-c', '--class', '-n', '--classdata', '-p', '--pid'),
  },
  stdbuf: {
    valueFlags: flags('-i', '--input', '-o', '--output', '-e', '--error'),
  },
  strace: {
    valueFlags: flags('-e', '-o', '-p', '-s', '-u', '-P', '-E'),
  },
  ltrace: {
    valueFlags: flags('-e', '-o', '-p', '-s', '-u', '-l'),
  },
  su: {
    valueFlags: flags('-s', '--shell', '-g', '--group', '-G', '--supp-group'),
    commandFlags: flags('-c', '--command'),
    runsRest: false,
  },
  runuser: {
    valueFlags: flags('-u', '--user', '-g', '--group', '-s', '--shell'),
    commandFlags: flags('-c', '--command'),
    runsRest: false,
  },
};

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish']);
const SHELL_VALUE_FLAGS = flags('-o', '+o', '-O', '+O', '--rcfile', '--init-file');

const PARALLEL_SHORT_VALUE_FLAGS = ['-a', '-C', '-d', '-E', '-I', '-j', '-J', '-P', '-s', '-S'] as const;
const PARALLEL_BOOLEAN_SHORT_CHARS = new Set(['0', 'k', 'q', 'r', 't', 'u', 'v']);
const PARALLEL_VALUE_FLAGS = flags(
  ...PARALLEL_SHORT_VALUE_FLAGS,
  '--jobs', '--max-chars', '--max-procs',
  '--delay', '--timeout', '--retries', '--workdir', '--wd', '--results', '--result', '--res',
  '--joblog', '--delimiter', '--env', '--halt', '--halt-on-error',
  '--nice', '--load', '--memfree', '--memsuspend', '--block', '--blocksize', '--block-size',
  '--recstart', '--recend', '--header', '--tmpdir', '--tempdir', '--id', '--semaphorename',
);
const PARALLEL_BOOLEAN_LONG_FLAGS = flags(
  '--quote', '--no-run-if-empty', '--null', '--keep-order', '--line-buffer', '--linebuffer',
  '--ungroup', '--group', '--dry-run', '--dryrun', '--verbose', '--quiet', '--silent',
  '--will-cite', '--no-notice',
);
const PARALLEL_OPAQUE_LONG_FLAGS = flags(
  '--arg-file', '--argfile', '--rpl', '--parens', '--arg-sep', '--arg-file-sep', '--colsep',
  '--filter', '--ssh', '--sshlogin', '--slf', '--sshloginfile', '--profile',
  '--limit', '--compress-program', '--decompress-program',
  '--sqlmaster', '--sqlworker', '--sqlandworker', '--dburl',
  '--pipepart', '--shebang', '--shebang-wrap',
  // Optional-value, Perl-transform, and multi-arg batching flags fail closed:
  '--replace', '--eof', '--max-lines', '--tagstring',
  '--multiple', '--max-args', '--max-replace-args',
);

export type ParallelOptionMatch =
  | { readonly kind: 'opaque'; readonly reason: string }
  | { readonly kind: 'replace'; readonly value: string; readonly step: number }
  | { readonly kind: 'value'; readonly step: number };

export function matchParallelOption(
  opt: string,
  nextOpt: string | undefined,
  optBuilt = false,
  nextBuilt = false,
): ParallelOptionMatch | undefined {
  if (optBuilt) {
    return { kind: 'opaque', reason: `parallel uses dynamic option ${opt}` };
  }
  if (opt.startsWith('--')) {
    const eq = opt.indexOf('=');
    const flag = eq > 0 ? opt.slice(0, eq) : opt;
    if (PARALLEL_OPAQUE_LONG_FLAGS.has(flag)) {
      return { kind: 'opaque', reason: `parallel uses opaque option ${flag}` };
    }
    if (eq > 0) {
      if (PARALLEL_VALUE_FLAGS.has(flag)) {
        return { kind: 'value', step: 1 };
      }
      return { kind: 'opaque', reason: `parallel uses unrecognized long option ${flag}` };
    }
    if (PARALLEL_VALUE_FLAGS.has(flag)) {
      if (nextBuilt) return { kind: 'opaque', reason: `parallel ${flag} uses dynamic value` };
      return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
    }
    if (PARALLEL_BOOLEAN_LONG_FLAGS.has(flag)) {
      return undefined;
    }
    return { kind: 'opaque', reason: `parallel uses unrecognized long option ${flag}` };
  }
  if (!opt.startsWith('-') || opt.length < 2) return undefined;
  if (opt === '-a' || opt.startsWith('-a')) return { kind: 'opaque', reason: 'parallel reads from arg-file (-a)' };
  if (opt === '-C' || opt.startsWith('-C')) return { kind: 'opaque', reason: 'parallel splits columns (-C)' };
  if (opt === '-J' || opt.startsWith('-J')) return { kind: 'opaque', reason: 'parallel loads profile (-J)' };
  if (opt === '-S' || opt.startsWith('-S')) return { kind: 'opaque', reason: 'parallel runs via sshlogin (-S)' };
  if (opt === '-I') {
    if (nextBuilt || nextOpt === '') return { kind: 'opaque', reason: 'parallel -I uses dynamic or empty replace token' };
    return { kind: 'replace', value: nextOpt ?? '{}', step: nextOpt !== undefined ? 2 : 1 };
  }
  if (opt.startsWith('-I') && opt.length > 2) {
    return { kind: 'replace', value: opt.slice(2), step: 1 };
  }
  // Clustered short options (e.g. `-0q`, `-qj 1`, `-kj 1`, `-qj+0`, `-kI{}`)
  if (opt.startsWith('-') && !opt.startsWith('--') && opt.length > 2 && /[0A-Za-z]/.test(opt[1]!)) {
    for (let cIdx = 1; cIdx < opt.length; cIdx += 1) {
      const ch = opt[cIdx]!;
      const rem = opt.slice(cIdx + 1);
      if (ch === 'a' || ch === 'C' || ch === 'J' || ch === 'S') {
        return { kind: 'opaque', reason: `parallel uses clustered opaque option ${opt}` };
      }
      if (ch === 'I') {
        if (rem.length === 0 && (nextBuilt || nextOpt === '')) {
          return { kind: 'opaque', reason: `parallel ${opt} uses dynamic or empty replace value` };
        }
        return rem.length > 0
          ? { kind: 'replace', value: rem, step: 1 }
          : { kind: 'replace', value: nextOpt ?? '{}', step: nextOpt !== undefined ? 2 : 1 };
      }
      if (ch === 'd' || ch === 'E' || ch === 'j' || ch === 'P' || ch === 's') {
        if (rem.length === 0 && nextBuilt) {
          return { kind: 'opaque', reason: `parallel ${opt} uses dynamic option value` };
        }
        return { kind: 'value', step: rem.length > 0 ? 1 : (nextOpt !== undefined ? 2 : 1) };
      }
      if (!PARALLEL_BOOLEAN_SHORT_CHARS.has(ch)) {
        return { kind: 'opaque', reason: `parallel uses unrecognized or optional-value short option -${ch} in ${opt}` };
      }
    }
    return undefined;
  }
  if (PARALLEL_VALUE_FLAGS.has(opt)) {
    if (nextBuilt) return { kind: 'opaque', reason: `parallel ${opt} uses dynamic value` };
    return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
  }
  if (opt.length === 2 && PARALLEL_BOOLEAN_SHORT_CHARS.has(opt[1]!)) return undefined;
  return { kind: 'opaque', reason: `parallel uses unrecognized or optional-value short option ${opt}` };
}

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
  if (rawGroups.length === 0 || rawGroups.some((g) => g.items.length === 0)) return undefined;

  let combos: W[][] = [[]];
  for (let gi = 0; gi < rawGroups.length; gi += 1) {
    const g = rawGroups[gi]!;
    if (g.linked && gi > 0) {
      const prevLen = rawGroups[gi - 1]!.items.length;
      if (g.items.length !== prevLen) return undefined;
      combos = combos.map((row, idx) => [...row, g.items[idx % g.items.length]!]);
    } else {
      const next: W[][] = [];
      for (const row of combos) {
        for (const item of g.items) {
          if (next.length >= maxCombinations) return undefined;
          next.push([...row, item]);
        }
      }
      combos = next;
    }
  }
  return {
    groups: rawGroups.map((g) => g.items),
    combinations: combos,
  };
}

type ShellPathClassification =
  | { readonly kind: 'home'; readonly resolved: string }
  | { readonly kind: 'absolute'; readonly resolved: string }
  | { readonly kind: 'relative'; readonly value: string }
  | { readonly kind: 'opaque-tilde'; readonly raw: string };

function classifyShellPath(word: ShellWord, homeDir: string): ShellPathClassification {
  // POSIX tilde expansion ONLY occurs when the leading `~` prefix is unquoted in the raw token.
  // Quoted `'~'/...` or `\~/...` is a literal relative path, while unquoted `~-`, `~+`, `~user/...`
  // depend on runtime OLDPWD/dirstack/passwd state and must fail closed as opaque.
  if (word.raw === '~') {
    return { kind: 'home', resolved: homeDir };
  }
  if (word.raw.startsWith('~/')) {
    return { kind: 'home', resolved: join(homeDir, word.value.slice(2)) };
  }
  if (word.raw.startsWith('~')) {
    return { kind: 'opaque-tilde', raw: word.raw };
  }
  if (isAbsolute(word.value)) {
    return { kind: 'absolute', resolved: resolve(word.value) };
  }
  return { kind: 'relative', value: word.value };
}

function readLocalScriptBounded(
  filePath: string,
  maxBytes: number,
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly tooLarge?: number; readonly reason: string } {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { ok: false, reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, tooLarge: st.size, reason: `Script exceeds ${maxBytes} byte limit` };
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > maxBytes) return { ok: false, tooLarge: n, reason: `Script exceeds ${maxBytes} byte limit` };
      // Skip binary ELF / Mach-O / null-byte executables
      for (let i = 0; i < Math.min(n, 512); i += 1) {
        if (buf[i] === 0) return { ok: false, reason: `Binary executable: ${filePath}` };
      }
      return { ok: true, content: buf.subarray(0, n).toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return { ok: false, reason: `Cannot read script "${filePath}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

function detectScriptLanguage(filePath: string, content: string): 'shell' | string {
  const firstLine = content.split('\n', 1)[0]?.trim() ?? '';
  if (firstLine.startsWith('#!')) {
    const shebang = firstLine.slice(2).trim().toLowerCase();
    if (/\b(?:sh|bash|zsh|dash|ksh|ash|mksh)\b/.test(shebang)) return 'shell';
    if (/\bpython/.test(shebang)) return 'python';
    if (/\b(?:node|bun|deno)\b/.test(shebang)) return 'javascript';
    if (/\bperl\b/.test(shebang)) return 'perl';
    if (/\bruby\b/.test(shebang)) return 'ruby';
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.ts')) return 'javascript';
  return 'shell';
}

/**
 * Walk every program executed by a shell command string through AST parsing,
 * wrapper unwrapping, nested `-c`/`eval`/`$(...)`/backtick/`find -exec`/`parallel` expansion,
 * `cd`/`pushd` directory tracking, and bounded local shell script reading.
 */
export function walkShellCommand(
  command: string,
  options: CommandWalkOptions,
  visitor?: CommandWalkVisitor,
): CommandWalkSummary {
  const maxDepth = Math.max(2, options.maxDepth ?? MAX_WALK_DEPTH);
  const maxScriptBytes = Math.max(1_024, options.maxScriptBytes ?? MAX_SCRIPT_BYTES);
  const readScripts = options.readScripts !== false;
  const homeDir = options.env?.['HOME']?.trim() || homedir();

  const programs: WalkedProgram[] = [];
  const unreadReasons: string[] = [];
  const reconstructedCommands: string[] = [];
  const visitedScripts = new Set<string>();
  const activeScripts = new Set<string>();
  let totalScriptReads = 0;
  let tooDeep = false;
  let scriptTooLarge = false;

  const noteUnread = (reason: string): void => {
    unreadReasons.push(reason);
    visitor?.onUnread?.(reason);
  };
  const noteTooDeep = (reason: string): void => {
    tooDeep = true;
    visitor?.onTooDeep?.(reason);
  };

  interface DirStackEntry {
    readonly cwd: string;
    readonly opaque: boolean;
  }

  interface WalkState {
    cwd: string;
    cwdOpaque: boolean;
    dirStack: DirStackEntry[];
    cdpathSet: boolean;
    homeMutated: boolean;
    /** True when a conditional branch defined/unset a cwd-mutating function (`cd`/`pushd`/`popd`). */
    cwdBuiltinsOpaque: boolean;
    /** True if `export -f` / `declare -fx` exported shell functions to child bash processes. */
    exportedFunctions: boolean;
    /** True after `return`/`break`/`continue`/`exit` inside a block so unreachable trailing `cd` cannot clear opacity. */
    exitedEarly: boolean;
    /** Monotonic counter incremented on EVERY state mutation (defeats net-zero `cd a && false && cd b` tricks). */
    mutations: number;
    /** Monotonic counter incremented whenever `cd`/`pushd`/`popd`/`dirs`/`unset` function bindings change (defeats net-zero `cd() { :; } && false && unset -f cd;`). */
    cwdFnMutations: number;
    /** Monotonic per-function mutation counter (defeats net-zero create+unset on arbitrary functions `f`). */
    fnMutationSeq: Map<string, number>;
    functions: Map<string, readonly ShellNode[]>;
    /** Functions defined/modified inside conditional branches; calling any marks `cwd` & `cwdBuiltins` opaque. */
    opaqueFunctions: Set<string>;
    /** Functions mutated on the RHS of `&&` (possibly nested inside `{ ... }` / `g()` / `eval` / `source`); flushed into `opaqueFunctions` at `;`/`\n`/`||`. */
    pendingConditionalFns: Set<string>;
    aliases: Map<string, string>;
    /** True if bare `exec < ...` / `exec <<< ...` redirected stdin for the rest of the current shell. */
    stdinRedirected: boolean;
    /** True if `shopt -s lastpipe` (or dynamic `shopt`) ran in this shell so final pipeline stage may mutate parent state. */
    lastpipeEnabled: boolean;
    /** True if `PATH` was modified in this shell or prefix env (monotonic fail-closed for bare commands / `source`). */
    pathMutated: boolean;
    /** Startup script paths set via `BASH_ENV` or `ENV` (append-only so `ENV=` never clobbers `BASH_ENV`). */
    bashEnvWords: ShellWord[];
  }

  const cloneWalkState = (state: WalkState): WalkState => ({
    cwd: state.cwd,
    cwdOpaque: state.cwdOpaque,
    dirStack: state.dirStack.map((e) => ({ cwd: e.cwd, opaque: e.opaque })),
    cdpathSet: state.cdpathSet,
    homeMutated: state.homeMutated,
    cwdBuiltinsOpaque: state.cwdBuiltinsOpaque,
    exportedFunctions: state.exportedFunctions,
    exitedEarly: state.exitedEarly,
    mutations: state.mutations,
    cwdFnMutations: state.cwdFnMutations,
    fnMutationSeq: new Map(state.fnMutationSeq),
    functions: new Map(state.functions),
    opaqueFunctions: new Set(state.opaqueFunctions),
    pendingConditionalFns: new Set(state.pendingConditionalFns),
    aliases: new Map(state.aliases),
    stdinRedirected: state.stdinRedirected,
    lastpipeEnabled: state.lastpipeEnabled,
    pathMutated: state.pathMutated,
    bashEnvWords: [...state.bashEnvWords],
  });

  /**
   * Fresh exec'd child process state (`bash -c`, `sh -c`, `busybox`, `find -exec`, `parallel`,
   * external wrappers, non-sourced scripts): clears parent shell-local `functions`, `dirStack`,
   * `aliases`, `lastpipeEnabled`, and `exitedEarly` while preserving `cwd`/`CDPATH`/`HOME`/`PATH`/`BASH_ENV`/`stdinRedirected`.
   */
  const cloneChildProcessState = (state: WalkState): WalkState => ({
    cwd: state.cwd,
    cwdOpaque: state.cwdOpaque,
    dirStack: [],
    cdpathSet: state.cdpathSet,
    homeMutated: state.homeMutated,
    cwdBuiltinsOpaque: state.exportedFunctions,
    exportedFunctions: state.exportedFunctions,
    exitedEarly: false,
    mutations: state.mutations,
    cwdFnMutations: state.cwdFnMutations,
    fnMutationSeq: new Map(),
    functions: new Map(),
    opaqueFunctions: new Set(),
    pendingConditionalFns: new Set(),
    aliases: new Map(),
    stdinRedirected: state.stdinRedirected,
    lastpipeEnabled: false,
    pathMutated: state.pathMutated,
    bashEnvWords: [...state.bashEnvWords],
  });

  const markOpaqueControlFlow = (state: WalkState): void => {
    state.cwdOpaque = true;
    state.dirStack = [];
  };

  /** Monotonic fail-closed taint when a dynamic variable name (`export "$X"`, `read "$V"`, `declare -n`, `(( $V = 1 ))`) is mutated. */
  const markDynamicVarMutation = (targetState: WalkState): void => {
    targetState.cdpathSet = true;
    targetState.homeMutated = true;
    targetState.pathMutated = true;
    markOpaqueControlFlow(targetState);
    targetState.mutations += 1;
  };

  const hasInputRedirect = (redirects: readonly ShellRedirect[]): boolean =>
    redirects.some((r) => {
      const op = r.operator.replace(/^\d+/, '');
      return op === '<' || op === '<>' || op === '<&' || op.startsWith('<<');
    });

  const CWD_BUILTIN_FN_NAMES = new Set(['cd', 'pushd', 'popd', 'dirs', 'unset']);

  const bumpFnMutation = (state: WalkState, fnName: string): void => {
    state.fnMutationSeq.set(fnName, (state.fnMutationSeq.get(fnName) ?? 0) + 1);
    if (CWD_BUILTIN_FN_NAMES.has(fnName)) state.cwdFnMutations += 1;
  };

  const taintChangedFunctions = (before: WalkState, after: WalkState, target: WalkState): void => {
    const seen = new Set<string>([
      ...before.fnMutationSeq.keys(),
      ...after.fnMutationSeq.keys(),
      ...before.functions.keys(),
      ...after.functions.keys(),
    ]);
    for (const fnName of seen) {
      const bSeq = before.fnMutationSeq.get(fnName) ?? 0;
      const aSeq = after.fnMutationSeq.get(fnName) ?? 0;
      if (bSeq !== aSeq || before.functions.get(fnName) !== after.functions.get(fnName)) {
        target.opaqueFunctions.add(fnName);
        if (CWD_BUILTIN_FN_NAMES.has(fnName)) {
          target.cwdBuiltinsOpaque = true;
        }
      }
    }
  };

  const recordPendingConditionalFns = (before: WalkState, after: WalkState, target: WalkState): void => {
    const seen = new Set<string>([
      ...before.fnMutationSeq.keys(),
      ...after.fnMutationSeq.keys(),
      ...before.functions.keys(),
      ...after.functions.keys(),
    ]);
    for (const fnName of seen) {
      const bSeq = before.fnMutationSeq.get(fnName) ?? 0;
      const aSeq = after.fnMutationSeq.get(fnName) ?? 0;
      if (bSeq !== aSeq || before.functions.get(fnName) !== after.functions.get(fnName)) {
        target.pendingConditionalFns.add(fnName);
      }
    }
  };

  const flushPendingConditionalFns = (state: WalkState): void => {
    if (state.pendingConditionalFns.size === 0) return;
    for (const fnName of state.pendingConditionalFns) {
      state.opaqueFunctions.add(fnName);
      if (CWD_BUILTIN_FN_NAMES.has(fnName)) {
        state.cwdBuiltinsOpaque = true;
      }
    }
    state.pendingConditionalFns.clear();
  };

  const mergeConservativeBranchFlags = (parent: WalkState, branch: WalkState): void => {
    if (branch.exportedFunctions) parent.exportedFunctions = true;
    if (branch.cdpathSet) parent.cdpathSet = true;
    if (branch.homeMutated) parent.homeMutated = true;
    if (branch.stdinRedirected) parent.stdinRedirected = true;
    if (branch.lastpipeEnabled) parent.lastpipeEnabled = true;
    if (branch.pathMutated) parent.pathMutated = true;
    for (const bw of branch.bashEnvWords) {
      if (!parent.bashEnvWords.some((e) => e.raw === bw.raw && e.value === bw.value)) {
        parent.bashEnvWords.push(bw);
      }
    }
    for (const f of branch.opaqueFunctions) parent.opaqueFunctions.add(f);
    for (const f of branch.pendingConditionalFns) parent.pendingConditionalFns.add(f);
    taintChangedFunctions(parent, branch, parent);
    for (const [fnName, seq] of branch.fnMutationSeq) {
      const cur = parent.fnMutationSeq.get(fnName) ?? 0;
      if (seq > cur) parent.fnMutationSeq.set(fnName, seq);
    }
  };

  const didStateChange = (before: WalkState, after: WalkState): boolean =>
    before.mutations !== after.mutations ||
    before.cwd !== after.cwd ||
    before.cwdOpaque !== after.cwdOpaque ||
    before.cdpathSet !== after.cdpathSet ||
    before.homeMutated !== after.homeMutated ||
    before.cwdBuiltinsOpaque !== after.cwdBuiltinsOpaque ||
    before.dirStack.length !== after.dirStack.length ||
    before.dirStack.some((e, idx) => {
      const a = after.dirStack[idx];
      return !a || a.cwd !== e.cwd || a.opaque !== e.opaque;
    });

  const didCwdBuiltinFunctionChange = (before: WalkState, after: WalkState): boolean =>
    before.cwdBuiltinsOpaque !== after.cwdBuiltinsOpaque ||
    before.cwdFnMutations !== after.cwdFnMutations ||
    (['cd', 'pushd', 'popd', 'dirs', 'unset'] as const).some((fn) => before.functions.get(fn) !== after.functions.get(fn));

  const stripArraySubscript = (rawName: string): string => {
    const bracket = rawName.indexOf('[');
    const base = bracket >= 0 ? rawName.slice(0, bracket) : rawName;
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(base) ? base : '';
  };

  const recordArithmeticAssignments = (text: string, targetState: WalkState): void => {
    const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
    const isIdentCont = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
    const recordVar = (v: string): void => {
      if (v === 'CDPATH') {
        targetState.cdpathSet = true;
        targetState.mutations += 1;
      } else if (v === 'HOME') {
        targetState.homeMutated = true;
        targetState.mutations += 1;
      } else if (v === 'DIRSTACK') {
        markOpaqueControlFlow(targetState);
        targetState.mutations += 1;
      } else if (v === 'PATH') {
        targetState.pathMutated = true;
        targetState.mutations += 1;
      }
    };
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      // Prefix `++var` / `--var`
      if ((ch === '+' && text[i + 1] === '+') || (ch === '-' && text[i + 1] === '-')) {
        let j = i + 2;
        while (j < text.length && /\s/.test(text[j]!)) j += 1;
        if (j < text.length && isIdentStart(text[j]!)) {
          let end = j + 1;
          while (end < text.length && isIdentCont(text[end]!)) end += 1;
          recordVar(text.slice(j, end));
        }
        i += 2;
        continue;
      }
      if (isIdentStart(ch)) {
        let end = i + 1;
        while (end < text.length && isIdentCont(text[end]!)) end += 1;
        const name = text.slice(i, end);
        let after = end;
        // Skip arbitrary-depth balanced `[...]` array subscript (`cd[0 + 1]`, `cd[a[b[0]]]`)
        if (text[after] === '[') {
          let bDepth = 0;
          while (after < text.length) {
            if (text[after] === '[') bDepth += 1;
            else if (text[after] === ']') {
              bDepth -= 1;
              if (bDepth === 0) { after += 1; break; }
            }
            after += 1;
          }
        }
        while (after < text.length && /\s/.test(text[after]!)) after += 1;
        const restStr = text.slice(after);
        if (/^(?:\+\+|--|(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(restStr)) {
          recordVar(name);
        }
        i = end;
        continue;
      }
      i += 1;
    }
  };

  const collectAllNodeWords = (node: ShellNode, wordsOut: ShellWord[], assignsOut: ShellWord[]): void => {
    switch (node.kind) {
      case 'command': {
        assignsOut.push(...node.assignments);
        const hasShiftAssignRedir = node.redirects.some(
          (r) => (r.operator === '<<' || r.operator === '>>') && r.target.value.startsWith('='),
        );
        for (const w of node.words) {
          wordsOut.push(w);
          // Inside `(( cd <<= 1 ))` / `(( cd[0 + 1] <<= 1 ))` / `(( cd[a[0]] >>= 1 ))`, `<<`/`>>` was parsed
          // as a redirect so its position relative to `node.words` is lost; synthesize `<ident> <<=` for any
          // identifier (or array-indexed identifier prefix) in `node.words`.
          if (hasShiftAssignRedir) {
            const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/.exec(w.value);
            if (m) {
              wordsOut.push({ raw: m[1]!, value: m[1]!, built: false, substitutions: [] });
              wordsOut.push({ raw: '<<=', value: '<<=', built: false, substitutions: [] });
            }
          }
        }
        for (const r of node.redirects) {
          wordsOut.push(r.target);
        }
        return;
      }
      case 'pipeline':
        for (const c of node.commands) collectAllNodeWords(c, wordsOut, assignsOut);
        return;
      case 'list':
        for (const it of node.items) collectAllNodeWords(it.node, wordsOut, assignsOut);
        return;
      case 'subshell':
      case 'brace-group':
        collectAllNodeWords(node.body, wordsOut, assignsOut);
        for (const r of node.redirects) wordsOut.push(r.target);
        return;
      case 'compound':
        for (const b of node.body) collectAllNodeWords(b, wordsOut, assignsOut);
        for (const r of node.redirects) wordsOut.push(r.target);
        return;
    }
  };

  const applyEnvAssignments = (assignments: readonly ShellWord[], targetState: WalkState): void => {
    for (const a of assignments) {
      const eq = a.value.indexOf('=');
      if (eq <= 0) {
        // Dynamic `export "$X"` / `declare "$X"` could assign `CDPATH`, `HOME`, `DIRSTACK`, `PATH`, or `BASH_ENV`.
        if (a.built) {
          markDynamicVarMutation(targetState);
        }
        continue;
      }
      // Support `VAR=val`, `VAR+=val`, and array-element `VAR[idx]=val` / `VAR[idx]+=val`.
      const rawName = a.value.slice(0, eq).replace(/\+$/, '');
      const name = stripArraySubscript(rawName);
      const val = a.value.slice(eq + 1);
      // Dynamic LHS (`export "$V=$ws"`, `export "$V=1"`) cannot be statically identified -> mark conservatively.
      if (a.built && !name) {
        markDynamicVarMutation(targetState);
        continue;
      }
      if (name === 'CDPATH') {
        targetState.cdpathSet = val.length > 0 || a.built || a.value.slice(0, eq).endsWith('+');
        targetState.mutations += 1;
      } else if (name === 'HOME') {
        targetState.homeMutated = true;
        targetState.mutations += 1;
      } else if (name === 'DIRSTACK') {
        markOpaqueControlFlow(targetState);
        targetState.mutations += 1;
      } else if (name === 'PATH') {
        targetState.pathMutated = true;
        targetState.mutations += 1;
      } else if (name === 'BASH_ENV' || name === 'ENV') {
        if (val.length > 0 || a.built) {
          const rawEq = a.raw.indexOf('=');
          targetState.bashEnvWords.push({
            raw: rawEq >= 0 ? a.raw.slice(rawEq + 1) : val,
            value: val,
            built: a.built,
            substitutions: a.substitutions,
          });
          targetState.mutations += 1;
        }
      }
    }
  };

  const applyDirectoryChange = (
    state: WalkState,
    target: ShellWord,
    isInlineFlagValue = false,
    honorCdpath = false,
  ): void => {
    state.mutations += 1;
    if (state.exitedEarly || state.cwdBuiltinsOpaque) {
      // Unreachable/conditional `cd` after `return`/`break`/`continue`/`exit` or uncertain `cd()` override
      // must NEVER overwrite `state.cwd` or clear `state.cwdOpaque`.
      state.cwdOpaque = true;
      return;
    }
    if (target.built || target.value === '-' || target.value.length === 0) {
      state.cwdOpaque = true;
      return;
    }
    if (isInlineFlagValue && target.raw.startsWith('~')) {
      // `--chdir=~...` / `-C~...` tilde behavior varies by shell/tool; treat conservatively as opaque.
      state.cwdOpaque = true;
      return;
    }
    const classified = classifyShellPath(target, homeDir);
    if (classified.kind === 'opaque-tilde') {
      state.cwdOpaque = true;
      return;
    }
    if (classified.kind === 'home') {
      if (state.homeMutated) {
        state.cwdOpaque = true;
        return;
      }
      state.cwd = classified.resolved;
      state.cwdOpaque = false;
      return;
    }
    if (classified.kind === 'absolute') {
      state.cwd = classified.resolved;
      state.cwdOpaque = false;
      return;
    }
    // Relative target: when `CDPATH` is set, non-dot relative `cd` targets search `CDPATH` first!
    if (
      honorCdpath
      && state.cdpathSet
      && classified.value !== '.'
      && classified.value !== '..'
      && !classified.value.startsWith('./')
      && !classified.value.startsWith('../')
    ) {
      state.cwdOpaque = true;
      return;
    }
    // Only advance concrete `cwd` if `cwd` is known; never clear `cwdOpaque`.
    if (!state.cwdOpaque) {
      state.cwd = resolve(state.cwd, classified.value);
    }
  };

  const walkText = (text: string, state: WalkState, depth: number, pipedStdin = false): void => {
    if (!text.trim()) return;
    if (depth > maxDepth) {
      noteTooDeep(`Shell nesting depth exceeded ${maxDepth}`);
      return;
    }
    const parsed = parseCommandASTBounded(text);
    if (!parsed.ok) {
      if (parsed.reason === 'too-deep') noteTooDeep(`Shell AST depth exceeded while parsing: ${text.slice(0, 80)}`);
      else noteUnread(`Shell AST parser refused command (${parsed.reason})`);
      return;
    }
    if (parsed.ast) {
      walkNode(parsed.ast, state, depth, pipedStdin);
    }
  };

  const walkAndOrChain = (
    chain: readonly { readonly node: ShellNode; readonly operator?: '&&' | '||' | ';' | '&' | '\n' | undefined }[],
    state: WalkState,
    depth: number,
    pipedStdin = false,
  ): void => {
    const chainBefore = cloneWalkState(state);
    let chainMutated = false;
    for (let i = 0; i < chain.length; i += 1) {
      const item = chain[i]!;
      const prevOp = i > 0 ? chain[i - 1]!.operator : undefined;
      if (prevOp === '||') {
        // Right side of `||` runs only when the preceding pipeline fails: any prior `cd` or function
        // definition/unset in the preceding `&&` prefix (including nested `{ ... }`/`g()`/`eval`) may have been skipped!
        flushPendingConditionalFns(state);
        if (chainMutated) {
          taintChangedFunctions(chainBefore, state, state);
        }
        const branchState = cloneWalkState(state);
        if (chainMutated) markOpaqueControlFlow(branchState);
        walkNode(item.node, branchState, depth, pipedStdin);
        if (branchState.exitedEarly) state.exitedEarly = true;
        mergeConservativeBranchFlags(state, branchState);
        if (didStateChange(state, branchState)) {
          markOpaqueControlFlow(state);
          state.mutations += Math.max(1, branchState.mutations - state.mutations);
          if (didCwdBuiltinFunctionChange(state, branchState)) state.cwdBuiltinsOpaque = true;
          chainMutated = true;
        }
      } else {
        const before = cloneWalkState(state);
        walkNode(item.node, state, depth, pipedStdin);
        if (prevOp === '&&') {
          recordPendingConditionalFns(before, state, state);
        }
        if (didStateChange(before, state)) {
          chainMutated = true;
        }
      }
    }
  };

  const walkNode = (node: ShellNode, state: WalkState, depth: number, pipedStdin = false): void => {
    if (depth > maxDepth) {
      noteTooDeep(`Shell AST walk depth exceeded ${maxDepth}`);
      return;
    }
    switch (node.kind) {
      case 'list': {
        // Group items into and-or chains separated by `;`, `\n`, or `&`.
        let idx = 0;
        while (idx < node.items.length) {
          const chain: Array<{ readonly node: ShellNode; readonly operator?: '&&' | '||' | ';' | '&' | '\n' | undefined }> = [];
          while (idx < node.items.length) {
            const item = node.items[idx]!;
            chain.push(item);
            idx += 1;
            if (!item.operator || item.operator === ';' || item.operator === '\n' || item.operator === '&') {
              break;
            }
          }
          const terminator = chain[chain.length - 1]?.operator;
          if (terminator === '&') {
            // Background lists execute asynchronously in a subshell (still inherit piped/redirected stdin if any).
            const bgState = cloneWalkState(state);
            walkAndOrChain(chain, bgState, depth, pipedStdin);
            continue;
          }
          const before = cloneWalkState(state);
          walkAndOrChain(chain, state, depth, pipedStdin);
          // Across `;` or `\n`, an earlier `cd` may have failed (`cd /nonexistent; ./evil`) or been
          // skipped by `&&`/`||` (`false && cd /usr/bin; ./evil`), so any cwd/stack mutation leaves
          // subsequent statements with an opaque `cwd` (and any conditional function change taints `opaqueFunctions`).
          if (idx < node.items.length && (terminator === ';' || terminator === '\n')) {
            flushPendingConditionalFns(state);
            if (didStateChange(before, state)) {
              markOpaqueControlFlow(state);
              if (chain.length > 1) {
                taintChangedFunctions(before, state, state);
                if (didCwdBuiltinFunctionChange(before, state)) {
                  state.cwdBuiltinsOpaque = true;
                }
              }
            }
          }
        }
        return;
      }
      case 'pipeline': {
        if (node.negated && node.commands.length === 1) {
          // A negated single-command pipeline (`! cmd`) exits 0 precisely when `cmd` failed,
          // so any `cd` inside may have failed or been skipped; mark parent `cwdOpaque` on mutation.
          const pipeState = cloneWalkState(state);
          walkNode(node.commands[0]!, pipeState, depth, pipedStdin);
          if (pipeState.exitedEarly) state.exitedEarly = true;
          mergeConservativeBranchFlags(state, pipeState);
          if (didStateChange(state, pipeState)) {
            markOpaqueControlFlow(state);
            state.mutations += Math.max(1, pipeState.mutations - state.mutations);
            if (didCwdBuiltinFunctionChange(state, pipeState)) state.cwdBuiltinsOpaque = true;
          }
          return;
        }
        for (let idx = 0; idx < node.commands.length; idx += 1) {
          const sub = node.commands[idx]!;
          // Sub-commands in a pipeline run in subshells, EXCEPT under `shopt -s lastpipe` where
          // the final stage runs in the current shell — merge mutations conservatively if enabled.
          const pipeState: WalkState = node.commands.length > 1
            ? cloneWalkState(state)
            : state;
          walkNode(sub, pipeState, depth, idx > 0 || pipedStdin);
          if (node.commands.length > 1 && idx === node.commands.length - 1 && state.lastpipeEnabled) {
            if (pipeState.exitedEarly) state.exitedEarly = true;
            mergeConservativeBranchFlags(state, pipeState);
            if (didStateChange(state, pipeState)) {
              markOpaqueControlFlow(state);
              state.mutations += Math.max(1, pipeState.mutations - state.mutations);
            }
          }
        }
        return;
      }
      case 'subshell': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        // Bash arithmetic evaluation `(( cd = 1 ))`, `(( ++cd ))`, `(( (cd = 1) ))`, `(( cd = 1 | 2 ))`
        // parses as nested `subshell` (`( ( ... ) )`), yet mutates variables in the CURRENT shell!
        if (node.body.kind === 'subshell') {
          const arithWords: ShellWord[] = [];
          const arithAssigns: ShellWord[] = [];
          collectAllNodeWords(node.body.body, arithWords, arithAssigns);
          for (const a of arithAssigns) {
            applyEnvAssignments([a], state);
          }
          recordArithmeticAssignments(arithWords.map((w) => w.value).join(' '), state);
          if (arithWords.some((w) => w.built)) {
            markDynamicVarMutation(state);
          }
        }
        const subState = cloneWalkState(state);
        walkNode(node.body, subState, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        return;
      }
      case 'brace-group': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        walkNode(node.body, state, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        return;
      }
      case 'compound': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        const compoundPiped = pipedStdin || hasInputRedirect(node.redirects);
        if (node.headerWords && node.headerWords.length > 0) {
          inspectWordsForSubstitutions(node.headerWords, state, depth);
          // For C-style `for (( i=0, CDPATH=1; ... ))`, scan arithmetic assignments across header clauses;
          // for `for <var> in ...`, record `CDPATH` / `HOME` mutations.
          if (node.keyword === 'for') {
            if (node.arithmeticHeader) {
              recordArithmeticAssignments(node.headerWords.map((w) => w.value).join(' '), state);
              if (node.headerWords.some((w) => w.built)) {
                markDynamicVarMutation(state);
              }
            } else {
              const loopVar = node.headerWords[0]!;
              if (loopVar.built) {
                markDynamicVarMutation(state);
              } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(loopVar.value)) {
                if (loopVar.value === 'CDPATH') {
                  state.cdpathSet = true;
                  state.mutations += 1;
                } else if (loopVar.value === 'HOME') {
                  state.homeMutated = true;
                  state.mutations += 1;
                } else if (loopVar.value === 'DIRSTACK') {
                  markOpaqueControlFlow(state);
                  state.mutations += 1;
                } else if (loopVar.value === 'PATH') {
                  state.pathMutated = true;
                  state.mutations += 1;
                }
              }
            }
          }
        }
        if (node.keyword === 'function') {
          // Record function definition on current `state` (so subshells / `sh -c` / untaken branches stay isolated!)
          // and walk body on a clone so uncalled bodies are still inspected.
          // Monotonic fail-closed rule: defining ANY cwd-builtin override (`cd`/`pushd`/`popd`/`dirs`/`unset`)
          // permanently marks `cwdBuiltinsOpaque = true` for the rest of this shell so no `unset`/`readonly`/arithmetic
          // trick can ever claim `cd` was cleanly restored.
          if (node.name) {
            state.functions.set(node.name, node.body);
            state.mutations += 1;
            bumpFnMutation(state, node.name);
            if (CWD_BUILTIN_FN_NAMES.has(node.name)) {
              state.cwdBuiltinsOpaque = true;
            }
          }
          const fnState = cloneWalkState(state);
          for (const child of node.body) {
            walkNode(child, fnState, depth + 1);
          }
          return;
        }
        // Conditional / looping compound commands (`if`/`while`/`until`/`for`/`case`):
        // walk each branch on a cloned state; if any branch mutates `cwd`/`dirStack`/`functions`, mark subsequent
        // branches and the parent `state` opaque so unexecuted branches cannot poison parent `cwd`.
        let anyMutated = false;
        let cwdBuiltinsChanged = false;
        let anyExitedEarly = false;
        for (const child of node.body) {
          const branchState = cloneWalkState(state);
          if (anyMutated) markOpaqueControlFlow(branchState);
          walkNode(child, branchState, depth + 1, compoundPiped);
          if (branchState.exitedEarly) anyExitedEarly = true;
          mergeConservativeBranchFlags(state, branchState);
          if (didStateChange(state, branchState)) {
            anyMutated = true;
            if (didCwdBuiltinFunctionChange(state, branchState)) {
              cwdBuiltinsChanged = true;
            }
          }
        }
        if (anyExitedEarly) {
          state.exitedEarly = true;
        }
        if (anyMutated) {
          // For loops (`for`/`while`/`until`), iteration 2+ runs the condition and earlier body
          // statements in the mutated directory from iteration 1: re-walk with `cwdOpaque = true`.
          if (node.keyword === 'for' || node.keyword === 'while' || node.keyword === 'until') {
            for (const child of node.body) {
              const iterState = cloneWalkState(state);
              markOpaqueControlFlow(iterState);
              walkNode(child, iterState, depth + 1, compoundPiped);
            }
          }
          markOpaqueControlFlow(state);
          state.mutations += 1;
          if (cwdBuiltinsChanged) state.cwdBuiltinsOpaque = true;
        }
        return;
      }
      case 'command': {
        walkSimpleCommand(node, state, depth, pipedStdin);
        return;
      }
    }
  };

  const inspectWordsForSubstitutions = (words: readonly ShellWord[], state: WalkState, depth: number): void => {
    for (const w of words) {
      // Track parameter-expansion default assignments (`${CDPATH:=/ws}`, `${CDPATH[0]:=/ws}`, `${HOME=/tmp}`).
      if (w.built && w.raw.includes('${')) {
        const paramAssignRe = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?:?=/g;
        let m: RegExpExecArray | null;
        while ((m = paramAssignRe.exec(w.raw)) !== null) {
          const varName = m[1]!;
          if (varName === 'CDPATH') {
            state.cdpathSet = true;
            state.mutations += 1;
          } else if (varName === 'HOME') {
            state.homeMutated = true;
            state.mutations += 1;
          } else if (varName === 'DIRSTACK') {
            markOpaqueControlFlow(state);
            state.mutations += 1;
          } else if (varName === 'PATH') {
            state.pathMutated = true;
            state.mutations += 1;
          }
        }
      }
      // Track arithmetic expansion assignments (`$(( CDPATH = 1 ))`, `$(( $V = 1 ))`, `$(( `echo CDPATH` = 1 ))`) in word positions.
      if (w.built && w.raw.includes('$((')) {
        let searchFrom = 0;
        while (searchFrom < w.raw.length) {
          const idx = w.raw.indexOf('$((', searchFrom);
          if (idx < 0) break;
          const close = findArithmeticParenClose(w.raw, idx + 1);
          if (close < 0) break;
          const arithBody = w.raw.slice(idx + 3, close - 1);
          recordArithmeticAssignments(arithBody, state);
          if (arithBody.includes('$') || arithBody.includes('`')) {
            markDynamicVarMutation(state);
          }
          searchFrom = close + 1;
        }
      }
      for (const sub of w.substitutions) {
        const subState = cloneWalkState(state);
        walkText(sub, subState, depth + 1);
      }
    }
  };

  const inspectRedirectsForSubstitutions = (redirects: readonly ShellRedirect[], state: WalkState, depth: number): void => {
    for (const r of redirects) {
      inspectWordsForSubstitutions([r.target], state, depth);
    }
  };

  const inspectScriptFile = (
    word: ShellWord,
    state: WalkState,
    depth: number,
    propagateCwd = false,
    pipedStdin = false,
    forceShell = false,
  ): void => {
    if (word.built) {
      noteUnread(`Dynamic shell script path "${word.value}" is built at runtime`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (!readScripts) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const classified = classifyShellPath(word, homeDir);
    if (classified.kind === 'opaque-tilde') {
      noteUnread(`Opaque tilde script path "${classified.raw}" cannot be statically resolved`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'home' && state.homeMutated) {
      noteUnread(`Tilde script path "${word.value}" after HOME mutation`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'relative' && state.cwdOpaque) {
      noteUnread(`Relative script "${word.value}" after opaque directory change`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const resolved =
      classified.kind === 'home' || classified.kind === 'absolute'
        ? classified.resolved
        : resolve(state.cwd, classified.value);
    if (totalScriptReads >= 64) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      noteTooDeep(`Local script inspection cap (64) reached at "${resolved}"`);
      return;
    }
    if (propagateCwd) {
      // Sourced files (`.` / `source`) MUST re-execute on every sequential invocation (e.g. after a subshell)
      // to propagate `cwd` changes; guard only against active cyclic recursion!
      if (activeScripts.has(resolved)) {
        markOpaqueControlFlow(state);
        state.mutations += 1;
        return;
      }
    } else {
      const visitKey = `${resolved}\0${state.cwd}\0${state.cwdOpaque ? '1' : '0'}\0${pipedStdin ? '1' : '0'}`;
      if (visitedScripts.has(visitKey)) return;
      visitedScripts.add(visitKey);
    }
    totalScriptReads += 1;
    const readRes = readLocalScriptBounded(resolved, maxScriptBytes);
    if (!readRes.ok) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      if (readRes.tooLarge !== undefined) {
        scriptTooLarge = true;
        visitor?.onScriptTooLarge?.(resolved, readRes.tooLarge);
      } else if (!readRes.reason.startsWith('Binary executable:')) {
        noteUnread(readRes.reason);
      }
      return;
    }
    // `source`/`.` and shell interpreter invocations (`sh`/`bash`/`--rcfile`) ALWAYS execute the file as shell commands regardless of extension (`.py`, `.js`, `.ts`, etc.).
    const lang = propagateCwd || forceShell ? 'shell' : detectScriptLanguage(resolved, readRes.content);
    if (lang === 'shell') {
      activeScripts.add(resolved);
      try {
        const prevExited = state.exitedEarly;
        walkText(readRes.content, propagateCwd ? state : cloneChildProcessState(state), depth + 1, pipedStdin);
        if (propagateCwd) state.exitedEarly = prevExited;
      } finally {
        activeScripts.delete(resolved);
      }
    } else {
      visitor?.onCode?.({ language: lang, code: readRes.content, path: resolved });
    }
  };

  const inspectSystemdProperty = (propWord: ShellWord, targetState: WalkState): void => {
    if (propWord.built) {
      targetState.cwdOpaque = true;
      targetState.mutations += 1;
      return;
    }
    if (!propWord.value.startsWith('WorkingDirectory=')) return;
    const val = propWord.value.slice('WorkingDirectory='.length);
    const rawIdx = propWord.raw.indexOf('=');
    applyDirectoryChange(
      targetState,
      {
        raw: rawIdx >= 0 ? propWord.raw.slice(rawIdx + 1) : val,
        value: val,
        built: propWord.built,
        substitutions: propWord.substitutions,
      },
      true,
    );
  };

  /**
   * Split GNU `env -S` / `--split-string` directly into argv `ShellWord`s:
   * handles `\_` (space), `\c` (stop), `\t`/`\n`/`\r`/`\f`/`\v`, `'...'`, `"..."`, and literal
   * backslash escapes (`\'`, `\"`, `\#`, `\$`, `\\`) without feeding decoded quotes back through shell syntax parsing.
   */
  const splitGnuEnvString = (raw: string): ShellWord[] => {
    const out: ShellWord[] = [];
    let buf = '';
    let hasToken = false;
    let tokenBuilt = false;
    let inSingle = false;
    let inDouble = false;
    const flush = (): void => {
      if (hasToken) {
        out.push({ raw: buf, value: buf, built: tokenBuilt, substitutions: [] });
        buf = '';
        hasToken = false;
        tokenBuilt = false;
      }
    };
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (!inSingle && !inDouble && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r')) {
        flush();
        continue;
      }
      if (!inSingle && !inDouble && ch === '#' && !hasToken) {
        break;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        hasToken = true;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        hasToken = true;
        continue;
      }
      if (!inSingle && ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === 'c') break;
        if (!inDouble && next === '_') { flush(); i += 1; continue; }
        hasToken = true;
        if (next === 't') buf += '\t';
        else if (next === 'n') buf += '\n';
        else if (next === 'r') buf += '\r';
        else if (next === 'f') buf += '\f';
        else if (next === 'v') buf += '\v';
        else buf += next;
        i += 1;
        continue;
      }
      if (!inSingle && ch === '$' && raw[i + 1] === '{') {
        tokenBuilt = true;
      }
      hasToken = true;
      buf += ch;
    }
    flush();
    return out;
  };

  const runWrapperCommandFlag = (
    prog: string,
    flagName: string,
    cmdWord: ShellWord,
    targetState: WalkState,
    depth: number,
    pipedStdin = false,
  ): void => {
    if (cmdWord.built) {
      noteUnread(`${prog} ${flagName} executes dynamic command "${cmdWord.value}"`);
    }
    // `env -S` / `--split-string` splits `env` options & VAR=val assignments, NOT a bare shell command.
    if (prog === 'env' && (flagName === '-S' || flagName === '--split-string')) {
      const splitWords = splitGnuEnvString(cmdWord.value);
      if (splitWords.length > 0) {
        walkProgramWords(
          [{ raw: 'env', value: 'env', built: false, substitutions: [] }, ...splitWords],
          [],
          targetState,
          depth + 1,
          pipedStdin ? { pipedStdin: true } : undefined,
        );
      }
      return;
    }
    walkText(cmdWord.value, targetState, depth + 1, pipedStdin);
  };

  const SAFE_SHELL_BUILTINS_FOR_PATH = new Set([
    ':', 'cd', 'pushd', 'popd', 'dirs', 'pwd', 'export', 'declare', 'typeset', 'local', 'readonly',
    'unset', 'shift', 'set', 'shopt', 'alias', 'unalias', 'eval', 'exec', 'command', 'builtin',
    'read', 'mapfile', 'readarray', 'let', 'trap', 'return', 'exit', 'break', 'continue', 'wait',
    'echo', 'printf', 'test', '[', '[[', 'true', 'false',
  ]);

  const walkProgramWords = (
    words: readonly ShellWord[],
    redirects: readonly ShellRedirect[],
    state: WalkState,
    depth: number,
    optionsWalk?: {
      readonly bypassFunctions?: boolean | undefined;
      readonly prefixAssignments?: readonly ShellWord[] | undefined;
      readonly pipedStdin?: boolean | undefined;
      readonly externalExec?: boolean | undefined;
    },
  ): void => {
    if (words.length === 0) return;
    if (depth > maxDepth) {
      noteTooDeep(`Wrapper recursion exceeded ${maxDepth}`);
      return;
    }

    const head = words[0]!;
    const rawProgram = head.value;
    const prog = basename(rawProgram).toLowerCase();
    const rest = words.slice(1);
    const args = rest.map((w) => w.value);
    const commandText = words.map((w) => w.value).join(' ');
    const bypassFunctions = optionsWalk?.bypassFunctions === true;

    // Check conditionally-defined/redefined functions BEFORE `definedFnBody` so a stale pre-branch
    // body cannot short-circuit opacity (`f() { :; }; if true; then f() { cd /var; }; fi; f`).
    const isOpaqueFn = !bypassFunctions && !head.built && state.opaqueFunctions.has(rawProgram);
    if (isOpaqueFn) {
      markOpaqueControlFlow(state);
      state.cwdBuiltinsOpaque = true;
      state.mutations += 1;
    }

    // Check defined shell functions FIRST (before builtin side-effect handlers like `unset`/`export`/`cd`)
    // so overriding `unset() { :; }` or `cd() { :; }` behaves identically to bash/POSIX shells!
    const definedFnBody = !bypassFunctions && !head.built ? state.functions.get(rawProgram) : undefined;
    if (definedFnBody) {
      const walkedFn: WalkedProgram = {
        program: prog,
        rawProgram,
        programBuilt: head.built,
        args,
        words,
        redirects,
        cwd: state.cwd,
        commandText,
      };
      programs.push(walkedFn);
      reconstructedCommands.push(commandText);
      visitor?.onProgram?.(walkedFn);
      const prevExited = state.exitedEarly;
      const prePrefixCdpath = state.cdpathSet;
      const prePrefixHome = state.homeMutated;
      const prePrefixPath = state.pathMutated;
      const prePrefixBashEnvLen = state.bashEnvWords.length;
      state.exitedEarly = false;
      let prefixTouchedCdpath = false;
      let prefixTouchedHome = false;
      let prefixTouchedPath = false;
      let prefixAddedBashEnv = 0;
      if (optionsWalk?.prefixAssignments?.length) {
        const probe = cloneWalkState(state);
        applyEnvAssignments(optionsWalk.prefixAssignments, probe);
        prefixTouchedCdpath = probe.cdpathSet !== prePrefixCdpath;
        prefixTouchedHome = probe.homeMutated !== prePrefixHome;
        prefixTouchedPath = probe.pathMutated !== prePrefixPath;
        if (prefixTouchedCdpath) state.cdpathSet = probe.cdpathSet;
        if (prefixTouchedHome) state.homeMutated = probe.homeMutated;
        if (prefixTouchedPath) state.pathMutated = probe.pathMutated;
        if (probe.bashEnvWords.length > prePrefixBashEnvLen) {
          const added = probe.bashEnvWords.slice(prePrefixBashEnvLen);
          state.bashEnvWords.push(...added);
          prefixAddedBashEnv = added.length;
        }
      }
      const fnPipedStdin = optionsWalk?.pipedStdin === true || hasInputRedirect(redirects);
      for (const child of definedFnBody) {
        walkNode(child, state, depth + 1, fnPipedStdin);
      }
      state.exitedEarly = prevExited;
      // Only roll back a prefix-scoped override if the prefix actually touched it
      // (never erase mutations made by the function body itself under an unrelated prefix like `FOO=1 f`!).
      if (prefixTouchedCdpath && !prePrefixCdpath) {
        state.cdpathSet = prePrefixCdpath;
      }
      if (prefixTouchedHome && !prePrefixHome) {
        state.homeMutated = prePrefixHome;
      }
      if (prefixTouchedPath && !prePrefixPath) {
        state.pathMutated = prePrefixPath;
      }
      if (prefixAddedBashEnv > 0 && state.bashEnvWords.length >= prePrefixBashEnvLen + prefixAddedBashEnv) {
        state.bashEnvWords.splice(prePrefixBashEnvLen, prefixAddedBashEnv);
      }
      if (isOpaqueFn) {
        markOpaqueControlFlow(state);
        state.cwdBuiltinsOpaque = true;
      }
      return;
    }

    // Track `export`/`declare`/`typeset`/`local`/`readonly`/`unset`/`printf -v`/`read`/`mapfile`/`readarray` mutations
    const recordTargetVar = (w: ShellWord | undefined): void => {
      if (!w) return;
      if (w.built) {
        markDynamicVarMutation(state);
        return;
      }
      const baseName = stripArraySubscript(w.value);
      if (baseName === 'CDPATH') {
        state.cdpathSet = true;
        state.mutations += 1;
      } else if (baseName === 'HOME') {
        state.homeMutated = true;
        state.mutations += 1;
      } else if (baseName === 'DIRSTACK') {
        markOpaqueControlFlow(state);
        state.mutations += 1;
      } else if (baseName === 'PATH') {
        state.pathMutated = true;
        state.mutations += 1;
      }
    };
    if (prog === 'export' || prog === 'declare' || prog === 'typeset' || prog === 'local' || prog === 'readonly') {
      let hasF = false;
      let hasX = false;
      let hasN = false;
      let hasDynamicOpt = false;
      let afterOpts = false;
      const acceptsPlusOpts = prog === 'declare' || prog === 'typeset' || prog === 'local';
      for (const w of rest) {
        if (!afterOpts && (w.value === '--' || w.value === '-')) { afterOpts = true; continue; }
        if (!afterOpts && w.built) {
          hasDynamicOpt = true;
          continue;
        }
        if (!afterOpts && (acceptsPlusOpts ? /^[+-][A-Za-z]+$/ : /^-[A-Za-z]+$/).test(w.value)) {
          if (w.value.startsWith('-')) {
            if (w.value.includes('f')) hasF = true;
            if (w.value.includes('x')) hasX = true;
            if (w.value.includes('n')) hasN = true;
          }
          continue;
        }
        afterOpts = true;
      }
      if ((prog === 'export' && (hasF || hasDynamicOpt)) || ((prog === 'declare' || prog === 'typeset') && ((hasF && hasX) || hasDynamicOpt))) {
        state.exportedFunctions = true;
        state.mutations += 1;
      }
      if ((prog === 'declare' || prog === 'typeset' || prog === 'local') && (hasN || hasDynamicOpt)) {
        markDynamicVarMutation(state);
      }
      applyEnvAssignments(rest, state);
    } else if (prog === 'let') {
      for (const w of rest) {
        if (w.built) {
          markDynamicVarMutation(state);
        }
        recordArithmeticAssignments(w.value, state);
      }
    } else if (prog === 'read') {
      const READ_VALUE_CHARS = new Set(['p', 'd', 'n', 'N', 't', 'u', 'i']);
      let ri = 0;
      let sawDynamicReadOpt = false;
      while (ri < rest.length) {
        const w = rest[ri]!;
        if (w.value === '--') { ri += 1; break; }
        if (w.built) {
          sawDynamicReadOpt = true;
          markDynamicVarMutation(state);
          ri += 1;
          continue;
        }
        if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
          let consumedNext = false;
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            const rem = w.value.slice(cIdx + 1);
            if (ch === 'a') {
              if (rem.length > 0) {
                recordTargetVar({ ...w, raw: w.raw.slice(cIdx + 1), value: rem });
              } else {
                recordTargetVar(rest[ri + 1]);
                if (rest[ri + 1]) consumedNext = true;
              }
              break;
            }
            if (READ_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && rest[ri + 1]) consumedNext = true;
              break;
            }
          }
          ri += consumedNext ? 2 : 1;
          continue;
        }
        if (w.value.startsWith('-')) { ri += 1; continue; }
        break;
      }
      for (; ri < rest.length; ri += 1) {
        recordTargetVar(rest[ri]);
      }
      if (sawDynamicReadOpt) {
        for (const w of rest) {
          if (!w.built && !w.value.startsWith('-')) recordTargetVar(w);
        }
      }
    } else if (prog === 'mapfile' || prog === 'readarray') {
      const MAPFILE_VALUE_CHARS = new Set(['d', 'n', 'O', 's', 'u', 'C', 'c']);
      let mi = 0;
      let sawDynamicOpt = false;
      while (mi < rest.length) {
        const w = rest[mi]!;
        if (w.value === '--') { mi += 1; break; }
        if (w.built) {
          sawDynamicOpt = true;
          markDynamicVarMutation(state);
          noteUnread(`${prog} uses dynamic option "${w.value}"`);
          mi += 1;
          continue;
        }
        if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
          let consumedNext = false;
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            const rem = w.value.slice(cIdx + 1);
            if (ch === 'C') {
              const cbWord: ShellWord | undefined = rem.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
                : rest[mi + 1];
              if (rem.length === 0 && cbWord) consumedNext = true;
              if (cbWord) {
                if (cbWord.built) noteUnread(`${prog} -C executes dynamic callback "${cbWord.value}"`);
                const cbState = cloneWalkState(state);
                walkText(cbWord.value, cbState, depth + 1);
                if (cbState.exitedEarly) state.exitedEarly = true;
                mergeConservativeBranchFlags(state, cbState);
                if (didStateChange(state, cbState)) {
                  markOpaqueControlFlow(state);
                  state.mutations += Math.max(1, cbState.mutations - state.mutations);
                }
              }
              break;
            }
            if (MAPFILE_VALUE_CHARS.has(ch)) {
              if (cIdx + 1 >= w.value.length && rest[mi + 1]) consumedNext = true;
              break;
            }
          }
          mi += consumedNext ? 2 : 1;
          continue;
        }
        if (w.value.startsWith('-')) { mi += 1; continue; }
        break;
      }
      if (sawDynamicOpt) {
        for (const w of rest) {
          if (!w.built && !w.value.startsWith('-')) recordTargetVar(w);
        }
      } else if (mi < rest.length) {
        recordTargetVar(rest[mi]);
      }
    } else if (prog === 'shopt') {
      if (rest.some((w) => w.built || w.value === 'lastpipe')) {
        state.lastpipeEnabled = true;
        state.mutations += 1;
      }
    } else if (prog === 'trap') {
      let ti = 0;
      let isQueryOnly = false;
      while (ti < rest.length) {
        const w = rest[ti]!;
        if (w.value === '--') { ti += 1; break; }
        if (w.value === '-l' || w.value === '-p') {
          isQueryOnly = true;
          ti += 1;
          continue;
        }
        if (w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) noteUnread(`trap uses dynamic option "${w.value}"`);
          ti += 1;
          continue;
        }
        break;
      }
      if (!isQueryOnly && ti < rest.length) {
        const actionWord = rest[ti]!;
        // `trap - SIG` resets traps; any other action string executes shell code when the signal/EXIT fires.
        if (actionWord.built) {
          noteUnread(`trap executes dynamic handler "${actionWord.value}"`);
        }
        if (actionWord.value !== '-' && actionWord.value.trim().length > 0 && rest.length > ti + 1) {
          walkText(actionWord.value, cloneWalkState(state), depth + 1);
        }
      }
    } else if (prog === 'printf') {
      if (rest[0]?.built) {
        markDynamicVarMutation(state);
      }
      for (let pi = 0; pi < rest.length; pi += 1) {
        const w = rest[pi]!;
        if (w.value === '--') break;
        if (w.value === '-v' || (w.value.startsWith('-v') && w.value.length > 2)) {
          const varWord = w.value === '-v' ? rest[pi + 1] : { ...w, value: w.value.slice(2), raw: w.raw.slice(2) };
          if (!varWord) {
            markDynamicVarMutation(state);
          } else {
            recordTargetVar(varWord);
          }
          break;
        }
      }
    } else if (prog === 'unset') {
      // Monotonic fail-closed rule: `unset` NEVER clears `cdpathSet` or `cwdBuiltinsOpaque`, and any
      // `unset` targeting a function name taints that function in `opaqueFunctions` permanently.
      let afterOpts = false;
      for (const w of rest) {
        if (!afterOpts && (w.value === '--' || w.value === '-')) { afterOpts = true; continue; }
        if (w.built) {
          markDynamicVarMutation(state);
          state.cwdBuiltinsOpaque = true;
          continue;
        }
        if (!afterOpts && w.value.startsWith('-')) {
          continue;
        }
        afterOpts = true;
        const baseName = stripArraySubscript(w.value) || w.value;
        if (baseName === 'HOME') {
          state.homeMutated = true;
          state.mutations += 1;
        } else if (baseName === 'DIRSTACK') {
          markOpaqueControlFlow(state);
          state.mutations += 1;
        } else if (baseName === 'PATH') {
          state.pathMutated = true;
          state.mutations += 1;
        }
        if (CWD_BUILTIN_FN_NAMES.has(baseName)) {
          state.cwdBuiltinsOpaque = true;
          state.opaqueFunctions.add(baseName);
          state.mutations += 1;
          bumpFnMutation(state, baseName);
        } else if (state.functions.has(baseName)) {
          state.opaqueFunctions.add(baseName);
          state.mutations += 1;
          bumpFnMutation(state, baseName);
        }
      }
    } else if (prog === 'return' || prog === 'break' || prog === 'continue' || prog === 'exit') {
      state.exitedEarly = true;
      state.mutations += 1;
    }

    // Built-in `cd` / `pushd` / `popd` / `dirs` tracking (with prefix `CDPATH=`/`HOME=` awareness)
    if (prog === 'cd') {
      state.mutations += 1;
      if (state.exitedEarly || state.cwdBuiltinsOpaque) {
        state.cwdOpaque = true;
      } else {
        const cdState = optionsWalk?.prefixAssignments?.length ? cloneWalkState(state) : state;
        if (optionsWalk?.prefixAssignments?.length) {
          applyEnvAssignments(optionsWalk.prefixAssignments, cdState);
        }
        let destWord: ShellWord | undefined;
        let afterOpts = false;
        let unknownOpt = false;
        for (const w of rest) {
          if (!afterOpts && w.value === '--') {
            afterOpts = true;
            continue;
          }
          if (!afterOpts && /^-[PLe@]+$/.test(w.value)) continue;
          if (!afterOpts && w.value.startsWith('-') && w.value !== '-') {
            unknownOpt = true;
            break;
          }
          destWord = w;
          break;
        }
        if (unknownOpt) {
          cdState.cwdOpaque = true;
        } else if (!destWord) {
          if (cdState.homeMutated) {
            cdState.cwdOpaque = true;
          } else {
            cdState.cwd = homeDir;
            cdState.cwdOpaque = false;
          }
        } else {
          applyDirectoryChange(cdState, destWord, false, true);
        }
        state.cwd = cdState.cwd;
        state.cwdOpaque = cdState.cwdOpaque;
      }
    } else if (prog === 'pushd') {
      state.mutations += 1;
      if (state.exitedEarly || state.cwdBuiltinsOpaque || rest.some((w) => w.built)) {
        markOpaqueControlFlow(state);
      } else {
        const pushState = optionsWalk?.prefixAssignments?.length ? cloneWalkState(state) : state;
        if (optionsWalk?.prefixAssignments?.length) {
          applyEnvAssignments(optionsWalk.prefixAssignments, pushState);
        }
        let noChdir = false;
        let afterOpts = false;
        let rotationArg = false;
        let unknownOpt = false;
        let destWord: ShellWord | undefined;
        for (const w of rest) {
          if (!afterOpts && w.value === '--') {
            afterOpts = true;
            continue;
          }
          if (!afterOpts && w.value === '-n') {
            noChdir = true;
            continue;
          }
          if (!afterOpts && /^[+-]\d+$/.test(w.value)) {
            rotationArg = true;
            break;
          }
          if (!afterOpts && w.value.startsWith('-') && w.value !== '-') {
            unknownOpt = true;
            break;
          }
          destWord = w;
          break;
        }
        if (unknownOpt) {
          markOpaqueControlFlow(state);
        } else if (rotationArg || !destWord) {
          // Rotating or swapping directory stack invalidates our tracked stack order regardless of `-n`.
          state.dirStack = [];
          if (!noChdir) state.cwdOpaque = true;
        } else if (noChdir) {
          // `pushd -n <dir>` pushes onto stack WITHOUT changing current working directory.
          const pushed = cloneWalkState(pushState);
          applyDirectoryChange(pushed, destWord, false, true);
          state.dirStack.push({ cwd: pushed.cwd, opaque: true });
        } else {
          state.dirStack.push({ cwd: state.cwd, opaque: state.cwdOpaque });
          applyDirectoryChange(pushState, destWord, false, true);
          state.cwd = pushState.cwd;
          state.cwdOpaque = pushState.cwdOpaque;
        }
      }
    } else if (prog === 'popd') {
      state.mutations += 1;
      if (state.exitedEarly || state.cwdBuiltinsOpaque || rest.some((w) => w.built)) {
        markOpaqueControlFlow(state);
      } else {
        let noChdir = false;
        let afterOpts = false;
        let rotationOrUnknownArg = false;
        for (const w of rest) {
          if (!afterOpts && w.value === '--') {
            afterOpts = true;
            continue;
          }
          if (!afterOpts && w.value === '-n') {
            noChdir = true;
            continue;
          }
          // Any non-`-n` operand (`+N`, `-N`, or unrecognized arg) invalidates tracked stack order.
          rotationOrUnknownArg = true;
          break;
        }
        if (noChdir) {
          // `popd -n` mutates the stack without changing PWD; invalidate stack so future `popd` fails closed.
          state.dirStack = [];
        } else if (rotationOrUnknownArg) {
          markOpaqueControlFlow(state);
        } else {
          const prev = state.dirStack.pop();
          if (prev) {
            state.cwd = prev.cwd;
            state.cwdOpaque = prev.opaque;
          } else {
            state.cwdOpaque = true;
          }
        }
      }
    } else if (prog === 'dirs') {
      if (rest.some((w) => w.built || /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))) {
        state.dirStack = [];
        state.mutations += 1;
      }
    }

    // Track `alias name='cmd...'` definitions and expand alias invocations
    if (prog === 'alias') {
      for (const w of rest) {
        const eq = w.value.indexOf('=');
        if (eq > 0) {
          const name = w.value.slice(0, eq).trim();
          const body = w.value.slice(eq + 1).trim();
          if (name && body) {
            state.aliases.set(name, body);
            state.mutations += 1;
            walkText(body, cloneWalkState(state), depth + 1);
          }
        }
      }
    } else if (!head.built && state.aliases.has(rawProgram)) {
      // Alias expansion depends on interactive/`expand_aliases` & line boundaries: walk on a clone so
      // commands inside the alias are inspected, and if it mutates cwd/state, mark parent opaque (NEVER reset `cwd`).
      const body = state.aliases.get(rawProgram)!;
      const expanded = args.length > 0 ? `${body} ${args.join(' ')}` : body;
      const aliasState = cloneWalkState(state);
      walkText(expanded, aliasState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
      if (aliasState.exitedEarly) state.exitedEarly = true;
      mergeConservativeBranchFlags(state, aliasState);
      if (didStateChange(state, aliasState)) {
        markOpaqueControlFlow(state);
        state.mutations += Math.max(1, aliasState.mutations - state.mutations);
      }
    }

    const walked: WalkedProgram = {
      program: prog,
      rawProgram,
      programBuilt: head.built,
      args,
      words,
      redirects,
      cwd: state.cwd,
      commandText,
    };
    programs.push(walked);
    reconstructedCommands.push(commandText);
    visitor?.onProgram?.(walked);

    // If the program word itself is built dynamically (e.g. `"$CMD"`), mark unread
    if (head.built && !rawProgram.startsWith('/') && !/^[A-Za-z0-9_.-]+$/.test(rawProgram)) {
      noteUnread(`Dynamic program name "${rawProgram}" is built at runtime`);
    }

    // 1. `eval <args...>`
    if (prog === 'eval') {
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, state);
      }
      const joined = args.join(' ').trim();
      if (joined) {
        if (rest.some((w) => w.built)) {
          noteUnread(`eval executes dynamic text "${joined}"`);
        }
        walkText(joined, state, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
      }
      return;
    }

    // 2. `source <file>` / `. <file>` (runs in current shell -> propagates `cd`, prefix assignments, & piped/redirected stdin!)
    if (prog === 'source' || rawProgram === '.') {
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, state);
      }
      const target = rest[0]?.value === '--' ? rest[1] : rest[0];
      if (target) {
        if (state.pathMutated && !target.value.includes('/')) {
          noteUnread(`source "${target.value}" resolves bare filename via modified PATH`);
          markOpaqueControlFlow(state);
          state.mutations += 1;
        }
        inspectScriptFile(target, state, depth, true, optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects));
      }
      return;
    }

    // Modified `$PATH` fail-closed check BEFORE Steps 3-7 so early-return interpreters/wrappers (`PATH=sub find`,
    // `PATH=sub bash`, `env PATH=sub script`, `find -exec true`, `env PATH=sub true`) are all caught!
    if (!rawProgram.includes('/')) {
      const effectivePathMutated =
        state.pathMutated
        || Boolean(optionsWalk?.prefixAssignments?.some((a) => stripArraySubscript(a.value.slice(0, Math.max(0, a.value.indexOf('='))).replace(/\+$/, '')) === 'PATH'));
      if (effectivePathMutated && (optionsWalk?.externalExec || !SAFE_SHELL_BUILTINS_FOR_PATH.has(prog))) {
        noteUnread(`Command "${rawProgram}" resolves via modified PATH`);
      }
    }

    // 3. Shell interpreters: `sh -c '...'`, `sh -c - '...'`, `bash -c + '...'`, `bash -s ...`, `bash --rcfile ... -c '...'`
    if (SHELL_INTERPRETERS.has(prog)) {
      const subShellState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, subShellState);
      }
      // `BASH_ENV` / `ENV` startup files run in non-interactive subshells before `-c` or scripts!
      if (subShellState.bashEnvWords.length > 0) {
        const rcPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
        for (const bw of subShellState.bashEnvWords) {
          inspectScriptFile(bw, subShellState, depth, true, rcPiped, true);
        }
      }
      let i = 0;
      let sawCommandFlag = false;
      let sawStdinFlag = false;
      while (i < rest.length) {
        const w = rest[i]!;
        // In POSIX `sh` and `bash`, BOTH `--` and standalone `-` terminate option processing!
        if (w.value === '--' || w.value === '-') {
          i += 1;
          break;
        }
        // Standalone `+` is accepted by `bash`/`sh` as an empty `+`-flag and continues option parsing.
        if (w.value === '+') {
          i += 1;
          continue;
        }
        if (w.built) {
          noteUnread(`${prog} uses dynamic option/argument "${w.value}"`);
          if (w.value.startsWith('-') || w.value.startsWith('+')) {
            i += 1;
            continue;
          }
          break;
        }
        const rcPipedStdin = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
        if (SHELL_VALUE_FLAGS.has(w.value)) {
          const valWord = rest[i + 1];
          if (valWord && (w.value === '--rcfile' || w.value === '--init-file')) {
            inspectScriptFile(valWord, subShellState, depth, true, rcPipedStdin, true);
          }
          i += valWord ? 2 : 1;
          continue;
        }
        if (w.value.startsWith('--rcfile=') || w.value.startsWith('--init-file=')) {
          const eq = w.value.indexOf('=');
          const rawEq = w.raw.indexOf('=');
          inspectScriptFile(
            {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
              value: w.value.slice(eq + 1),
              built: w.built,
              substitutions: w.substitutions,
            },
            subShellState,
            depth,
            true,
            rcPipedStdin,
            true,
          );
          i += 1;
          continue;
        }
        // Clustered short flags: handle `-c`, `-s`, `-co noglob`, `-coo noglob errexit`, `-oc noglob`, `-cO extglob`, `+o noglob`
        if ((w.value.startsWith('-') || w.value.startsWith('+')) && !w.value.startsWith('--') && w.value.length > 1) {
          let valueCount = 0;
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (w.value.startsWith('-') && ch === 'c') sawCommandFlag = true;
            if (w.value.startsWith('-') && ch === 's') sawStdinFlag = true;
            if (ch === 'o' || ch === 'O') valueCount += 1;
          }
          i += 1 + Math.min(valueCount, Math.max(0, rest.length - 1 - i));
          continue;
        }
        if (w.value.startsWith('--')) {
          i += 1;
          continue;
        }
        break;
      }
      if (sawCommandFlag) {
        const cmdWord = rest[i];
        if (cmdWord) {
          if (cmdWord.built) {
            noteUnread(`${prog} -c executes dynamic command "${cmdWord.value}"`);
          }
          walkText(cmdWord.value, subShellState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
        }
      } else {
        // Under `-s`, positional operands are `$1..$N` (NOT a script file!) — commands come from stdin / `<` redirects.
        const scriptWord = sawStdinFlag ? undefined : rest[i];
        if (scriptWord) {
          inspectScriptFile(scriptWord, subShellState, depth, false, optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects), true);
        } else {
          if (optionsWalk?.pipedStdin || state.stdinRedirected) {
            noteUnread(`Shell interpreter "${prog}" reads commands from piped/redirected stdin`);
          }
          // Check `<`, `<>`, `<&`, `<<`, `<<-`, `<<<` (with optional fd prefix `0<>`, `0<&`) redirections
          for (const redir of redirects) {
            const op = redir.operator.replace(/^\d+/, '');
            if (op === '<' || op === '<>') {
              inspectScriptFile(redir.target, subShellState, depth, false, false, true);
            } else if (op.startsWith('<<') || op === '<&') {
              noteUnread(`${prog} reads commands from here-document/here-string/fd redirect (${redir.operator})`);
            }
          }
        }
      }
      return;
    }

    // 4. `busybox <applet> ...` (separate child process -> isolated child state with prefix assignments & pipedStdin)
    if (prog === 'busybox' && rest.length > 0) {
      const busyboxState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, busyboxState);
      }
      walkProgramWords(
        rest,
        redirects,
        busyboxState,
        depth + 1,
        optionsWalk?.pipedStdin ? { pipedStdin: true } : undefined,
      );
      return;
    }

    // 5. `find ... -exec / -execdir / -ok <cmd...> ; | {} +`
    if (prog === 'find') {
      const findBaseState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, findBaseState);
      }
      for (let i = 0; i < rest.length; i += 1) {
        const wFlag = rest[i]!;
        const flag = wFlag.value;
        if (wFlag.built) {
          noteUnread(`find uses dynamic argument/predicate "${flag}"`);
        }
        if (flag === '-exec' || flag === '-execdir' || flag === '-ok' || flag === '-okdir') {
          const inner: ShellWord[] = [];
          let j = i + 1;
          while (j < rest.length) {
            const w = rest[j]!;
            // POSIX/GNU `find` terminates `-exec` on `;` OR on `+` ONLY when immediately preceded by `{}`.
            if (w.value === ';' || (w.value === '+' && inner[inner.length - 1]?.value === '{}')) break;
            // Mark any `{}` placeholder word as dynamically `built` so `env {}` and `sh -c '{}'` fail closed.
            inner.push(w.value.includes('{}') ? { ...w, built: true } : w);
            j += 1;
          }
          if (inner.length > 0) {
            if (inner[0]!.value.includes('{}')) {
              noteUnread(`find ${flag} executes dynamic matched path "${inner[0]!.value}"`);
            }
            const execState =
              flag === '-execdir' || flag === '-okdir'
                ? { ...cloneChildProcessState(findBaseState), cwdOpaque: true }
                : cloneChildProcessState(findBaseState);
            const findPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
            walkProgramWords(inner, [], execState, depth + 1, {
              externalExec: true,
              ...(findPiped ? { pipedStdin: true } : {}),
            });
          }
          i = j;
        }
      }
      return;
    }

    // 6. GNU `parallel` with option parsing and `:::` / `:::+` combination expansion
    if (prog === 'parallel') {
      const childState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, childState);
      }
      let i = 0;
      let replaceToken = '{}';
      let quoteMode = false;
      while (i < rest.length) {
        const w = rest[i]!;
        const cur = w.value;
        if (cur === '--') { i += 1; break; }
        if (cur === ':::' || cur === ':::+' || cur === '::::' || cur === '::::+') break;
        if (!cur.startsWith('-')) break;
        if (cur === '-q' || cur === '--quote') {
          quoteMode = true;
          i += 1;
          continue;
        }
        if (cur === '--workdir' || cur === '--wd') {
          const dirWord = rest[i + 1];
          if (!dirWord || dirWord.value === '...') {
            childState.cwdOpaque = true;
          } else {
            applyDirectoryChange(childState, dirWord);
          }
          i += dirWord ? 2 : 1;
          continue;
        }
        if (cur.startsWith('--workdir=') || cur.startsWith('--wd=')) {
          const eq = cur.indexOf('=');
          const rawEq = w.raw.indexOf('=');
          const val = cur.slice(eq + 1);
          if (!val || val === '...') {
            childState.cwdOpaque = true;
          } else {
            applyDirectoryChange(
              childState,
              {
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : val,
                value: val,
                built: w.built,
                substitutions: w.substitutions,
              },
              true,
            );
          }
          i += 1;
          continue;
        }
        // Detect `-q` inside bundled short options BEFORE any value-taking option (`-0q`, `-qj 1`, `-qj+0`, `-rq`, `-kq`)
        if (cur.startsWith('-') && !cur.startsWith('--') && cur.length > 1 && /[0A-Za-z]/.test(cur[1]!)) {
          for (let cIdx = 1; cIdx < cur.length; cIdx += 1) {
            const ch = cur[cIdx]!;
            if (ch === 'q') { quoteMode = true; continue; }
            if ('aCJSdeEjilLnNPsI'.includes(ch)) break;
          }
        }
        const m = matchParallelOption(cur, rest[i + 1]?.value, w.built, rest[i + 1]?.built);
        if (!m) {
          i += 1;
          continue;
        }
        if (m.kind === 'opaque') {
          noteUnread(m.reason);
          return;
        }
        if (m.kind === 'replace') {
          replaceToken = m.value;
          i += m.step;
          continue;
        }
        i += m.step;
      }
      // If `find -exec` passed a dynamic `{}` placeholder into `parallel` (e.g. `parallel ::: '{}'` or `parallel '{}' ::: 1`),
      // mark unread immediately before `parallel` overwrites or reparses `{}`.
      if (rest.slice(i).some((w) => w.built && w.value.includes('{}'))) {
        noteUnread('parallel receives dynamic find {} placeholder');
      }
      const fileSepIdx = rest.findIndex((w, idx) => idx >= i && (w.value === '::::' || w.value === '::::+'));
      if (fileSepIdx >= 0) {
        noteUnread(`parallel reads arguments from external file (${rest[fileSepIdx]!.value})`);
        const beforeFileSep = rest.slice(i, fileSepIdx);
        if (beforeFileSep.length > 0) {
          if (quoteMode) {
            walkProgramWords(beforeFileSep, [], cloneChildProcessState(childState), depth + 1);
          } else {
            walkText(beforeFileSep.map((w) => w.value).join(' '), cloneChildProcessState(childState), depth + 1);
          }
        }
        return;
      }
      const sepIdx = rest.findIndex((w, idx) => idx >= i && (w.value === ':::' || w.value === ':::+'));
      const cmdTemplate = sepIdx >= 0 ? rest.slice(i, sepIdx) : rest.slice(i);
      if (sepIdx >= 0) {
        const expanded = expandParallelInputGroups(
          rest.slice(sepIdx),
          (w) => (w.value === ':::' || w.value === ':::+' ? w.value : undefined),
        );
        if (!expanded) {
          noteUnread('parallel input groups exceed expansion cap or are malformed');
          return;
        }
        if (cmdTemplate.length === 0) {
          for (const combo of expanded.combinations) {
            walkText(combo.map((w) => w.value).join(' '), cloneChildProcessState(childState), depth + 1);
          }
        } else {
          const anyBracePlaceholderRe = /\{[^}]*\}/;
          for (const combo of expanded.combinations) {
            const joined = combo.map((w) => w.value).join(' ');
            const hasPlaceholder = cmdTemplate.some(
              (w) => w.value.includes(replaceToken) || anyBracePlaceholderRe.test(w.value),
            );
            let opaqueTransform = false;
            const materialized: ShellWord[] = hasPlaceholder
              ? cmdTemplate.map((w) => {
                  let usedComboBuilt = false;
                  let val = w.value;
                  if (val.includes(replaceToken)) {
                    if (combo.some((item) => item.built)) usedComboBuilt = true;
                    val = val.replaceAll(replaceToken, joined);
                  }
                  val = val.replace(/\{(\d+)\}/g, (_m, nStr: string) => {
                    const idx = Number(nStr) - 1;
                    const item = combo[idx];
                    if (!item) { opaqueTransform = true; return ''; }
                    if (item.built) usedComboBuilt = true;
                    return item.value;
                  });
                  // Any remaining `{...}` placeholder (`{1.}`, `{-1}`, `{/}`, `{//}`, `{.}`, `{/.}`, `{= ... =}`) is dynamic -> fail closed!
                  if (anyBracePlaceholderRe.test(val)) {
                    opaqueTransform = true;
                  }
                  return { ...w, raw: val, value: val, built: w.built || usedComboBuilt };
                })
              : [...cmdTemplate, ...combo];
            if (opaqueTransform) {
              noteUnread(`parallel uses dynamic replacement transform in "${cmdTemplate.map((w) => w.value).join(' ')}"`);
            }
            // With `-q`/`--quote`, GNU parallel preserves per-argument quoting (argv semantics);
            // without `-q`, it joins tokens and runs them via `$SHELL -c`.
            if (quoteMode) {
              walkProgramWords(materialized, [], cloneChildProcessState(childState), depth + 1, { externalExec: true });
            } else {
              walkText(materialized.map((w) => w.value).join(' '), cloneChildProcessState(childState), depth + 1);
            }
          }
        }
      } else {
        // Without `:::` / `:::+`, GNU parallel reads arguments or commands from stdin -> unread!
        noteUnread('parallel reads arguments or commands from stdin');
        if (cmdTemplate.length > 0) {
          if (quoteMode) {
            walkProgramWords(cmdTemplate, [], cloneChildProcessState(childState), depth + 1);
          } else {
            walkText(cmdTemplate.map((w) => w.value).join(' '), cloneChildProcessState(childState), depth + 1);
          }
        }
      }
      return;
    }

    // 7. Standard wrapper programs (`sudo`, `env`, `command`, `builtin`, `time`, `timeout`, `flock`, `xargs`, `script`, `watch`, etc.)
    const spec = WRAPPER_SPECS[prog];
    if (spec) {
      // `command`, `builtin`, and bare keyword `time` run inside the current shell; external `/usr/bin/time` or other wrappers run in a child process.
      const runInSameShell = spec.sameShell === true && !rawProgram.includes('/');
      const childState = runInSameShell ? state : cloneChildProcessState(state);
      if (!runInSameShell && optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, childState);
      }
      // Mutable working copy of `rest` so `env -S` / `--split-string` can splice its split tokens
      // directly into the same `env` argument stream (preserving `-C`/`-u`/`VAR=val` for trailing operands!).
      const workRest: ShellWord[] = [...rest];
      let envSplitCount = 0;
      const spliceEnvSplit = (flagName: string, cmdWord: ShellWord, insertAt: number): void => {
        if (cmdWord.built) {
          noteUnread(`env ${flagName} executes dynamic command "${cmdWord.value}"`);
        }
        envSplitCount += 1;
        if (envSplitCount > 8) {
          noteTooDeep('env -S recursion exceeded limit');
          return;
        }
        const splitWords = splitGnuEnvString(cmdWord.value);
        if (splitWords.length > 0) {
          workRest.splice(insertAt, 0, ...splitWords);
        }
        if (cmdWord.value.includes("$'") || /[;&|<>`]|\$\(/.test(cmdWord.value)) {
          walkText(cmdWord.value, cloneWalkState(childState), depth + 1);
        }
      };
      let i = 0;
      let consumedPos = 0;
      let watchExecMode = false;
      while (i < workRest.length) {
        const w = workRest[i]!;
        if (w.value === '--') {
          i += 1;
          // GNU `env` still treats `NAME=VALUE` operands AFTER `--` as environment assignments!
          if (prog === 'env') {
            while (i < workRest.length && workRest[i]!.value.includes('=')) {
              applyEnvAssignments([workRest[i]!], childState);
              i += 1;
            }
          }
          break;
        }
        if (prog === 'command' && /^-[pvV]+$/.test(w.value)) {
          // `command -v` / `command -V` prints lookup path only and does NOT execute the operand.
          if (w.value.includes('v') || w.value.includes('V')) return;
          i += 1;
          continue;
        }
        if (prog === 'watch' && (w.value === '-x' || w.value === '--exec')) {
          watchExecMode = true;
          i += 1;
          continue;
        }
        if (
          (prog === 'env' || prog === 'sudo')
          && (isEnvAssignmentToken(w.value) || (prog === 'env' && !w.value.startsWith('-') && w.value.includes('=')))
        ) {
          applyEnvAssignments([w], childState);
          i += 1;
          continue;
        }
        if (spec.chdirFlags?.has(w.value)) {
          const dirWord = workRest[i + 1];
          if (dirWord) {
            applyDirectoryChange(childState, dirWord);
          } else {
            childState.cwdOpaque = true;
          }
          i += dirWord ? 2 : 1;
          continue;
        }
        if (spec.commandFlags?.has(w.value)) {
          const cmdWord = workRest[i + 1];
          i += cmdWord ? 2 : 1;
          if (cmdWord) {
            if (prog === 'env' && (w.value === '-S' || w.value === '--split-string')) {
              spliceEnvSplit(w.value, cmdWord, i);
            } else {
              runWrapperCommandFlag(prog, w.value, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
            }
          }
          continue;
        }
        if (spec.valueFlags?.has(w.value)) {
          const valWord = workRest[i + 1];
          if (prog === 'systemd-run' && valWord && (w.value === '-p' || w.value === '--property')) {
            inspectSystemdProperty(valWord, childState);
          }
          i += valWord ? 2 : 1;
          continue;
        }
        if (w.value.startsWith('-')) {
          if (w.built) {
            noteUnread(`${prog} uses dynamic option "${w.value}"`);
          }
          // Handle clustered or attached short options (e.g. `env -iC/tmp`, `sudo -nD/tmp`, `env -iS "..."`, `systemd-run -pWorkingDirectory=/tmp`)
          if (!w.value.startsWith('--') && w.value.length > 2) {
            let consumedNext = false;
            let pendingEnvSplit: { readonly flag: string; readonly word: ShellWord } | undefined;
            for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
              const shortFlag = `-${w.value[cIdx]!}`;
              const remVal = w.value.slice(cIdx + 1);
              if (spec.attachedOptionalFlags?.has(shortFlag)) {
                // Remainder of this token is the optional attached argument (e.g. `xargs -iI`), NOT more flags!
                break;
              }
              if (spec.chdirFlags?.has(shortFlag)) {
                if (remVal.length > 0) {
                  applyDirectoryChange(
                    childState,
                    {
                      raw: w.raw.slice(cIdx + 1),
                      value: remVal,
                      built: w.built,
                      substitutions: w.substitutions,
                    },
                    true,
                  );
                } else {
                  const dirWord = workRest[i + 1];
                  if (dirWord) {
                    applyDirectoryChange(childState, dirWord);
                    consumedNext = true;
                  } else {
                    childState.cwdOpaque = true;
                  }
                }
                break;
              }
              if (spec.commandFlags?.has(shortFlag)) {
                const cmdWord: ShellWord | undefined =
                  remVal.length > 0
                    ? {
                        raw: w.raw.slice(cIdx + 1),
                        value: remVal,
                        built: w.built,
                        substitutions: w.substitutions,
                      }
                    : workRest[i + 1];
                if (remVal.length === 0 && cmdWord) consumedNext = true;
                if (cmdWord) {
                  if (prog === 'env' && shortFlag === '-S') {
                    pendingEnvSplit = { flag: shortFlag, word: cmdWord };
                  } else {
                    runWrapperCommandFlag(prog, shortFlag, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
                  }
                }
                break;
              }
              if (spec.valueFlags?.has(shortFlag)) {
                if (remVal.length > 0) {
                  if (prog === 'systemd-run' && shortFlag === '-p') {
                    inspectSystemdProperty(
                      {
                        raw: w.raw.slice(cIdx + 1),
                        value: remVal,
                        built: w.built,
                        substitutions: w.substitutions,
                      },
                      childState,
                    );
                  }
                } else {
                  const valWord = workRest[i + 1];
                  if (valWord) {
                    if (prog === 'systemd-run' && shortFlag === '-p') {
                      inspectSystemdProperty(valWord, childState);
                    }
                    consumedNext = true;
                  }
                }
                break;
              }
            }
            i += consumedNext ? 2 : 1;
            if (pendingEnvSplit) {
              spliceEnvSplit(pendingEnvSplit.flag, pendingEnvSplit.word, i);
            }
            continue;
          }
          // Handle `--flag=val` for chdir, systemd-run property, & command flags
          const eq = w.value.indexOf('=');
          if (eq > 0) {
            const flagName = w.value.slice(0, eq);
            const rawEq = w.raw.indexOf('=');
            const valWord: ShellWord = {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
              value: w.value.slice(eq + 1),
              built: w.built,
              substitutions: w.substitutions,
            };
            if (spec.chdirFlags?.has(flagName)) {
              applyDirectoryChange(childState, valWord, true);
              i += 1;
              continue;
            }
            if (prog === 'systemd-run' && flagName === '--property') {
              inspectSystemdProperty(valWord, childState);
              i += 1;
              continue;
            }
            if (spec.commandFlags?.has(flagName)) {
              i += 1;
              if (prog === 'env' && flagName === '--split-string') {
                spliceEnvSplit(flagName, valWord, i);
              } else {
                runWrapperCommandFlag(prog, flagName, valWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
              }
              continue;
            }
          }
          i += 1;
          continue;
        }
        if (spec.positionals && consumedPos < spec.positionals) {
          if (w.built) {
            noteUnread(`${prog} uses dynamic positional/option "${w.value}"`);
          }
          consumedPos += 1;
          i += 1;
          continue;
        }
        if (spec.positionalPattern && consumedPos === 0 && spec.positionalPattern.test(w.value)) {
          consumedPos += 1;
          i += 1;
          continue;
        }
        // GNU `getopt_long` permutes flags after positionals for `runsRest: false` wrappers (e.g. `script -q /dev/null -c '...'`):
        // keep scanning for `commandFlags` instead of stopping at `/dev/null`!
        if (spec.runsRest === false) {
          if (w.built) {
            noteUnread(`${prog} uses dynamic argument/option "${w.value}"`);
          }
          i += 1;
          continue;
        }
        break;
      }
      if (prog === 'exec' && i >= workRest.length && hasInputRedirect(redirects)) {
        // Bare `exec < file` / `exec <<< "..."` persistently redirects stdin for the rest of the current shell!
        state.stdinRedirected = true;
        state.mutations += 1;
        return;
      }
      if (spec.runsRest !== false && i < workRest.length) {
        // `watch` executes its command string via `sh -c` unless `-x`/`--exec` is passed
        if (prog === 'watch' && !watchExecMode) {
          const restSlice = workRest.slice(i);
          if (restSlice.some((w) => w.built)) {
            noteUnread('watch executes dynamic command string');
          }
          walkText(restSlice.map((w) => w.value).join(' '), childState, depth + 1);
        } else {
          const nextOpts: {
            readonly bypassFunctions?: boolean | undefined;
            readonly prefixAssignments?: readonly ShellWord[] | undefined;
            readonly pipedStdin?: boolean | undefined;
            readonly externalExec?: boolean | undefined;
          } = {
            ...(spec.bypassFunctions ? { bypassFunctions: true } : {}),
            ...(runInSameShell && optionsWalk?.prefixAssignments ? { prefixAssignments: optionsWalk.prefixAssignments } : {}),
            ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
            ...(!runInSameShell ? { externalExec: true } : {}),
          };
          walkProgramWords(
            workRest.slice(i),
            redirects,
            childState,
            depth + 1,
            Object.keys(nextOpts).length > 0 ? nextOpts : undefined,
          );
        }
      }
      return;
    }

    // 8. Direct local script execution (`./tidy.sh`, `./deploy`, `scripts/evil`, `../run`, `/path/to/script`, `~/bin/tool`)
    //    In POSIX shells, ANY program word containing `/` executes directly relative to `cwd` (bypassing `$PATH`).
    //    Apply the system-binary skip ONLY to explicit absolute paths after normalization (`/bin/../tmp/evil`
    //    cannot evade inspection, and `/usr/bin/$CMD` marks unread). Non-absolute paths always route through
    //    `inspectScriptFile` (which handles `opaque-tilde`, `cwdOpaque`, and ignores null-byte ELF/Mach-O binaries).
    if (rawProgram.includes('/')) {
      const scriptPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      if (head.built) {
        inspectScriptFile(head, state, depth, false, scriptPiped);
      } else if (isAbsolute(rawProgram)) {
        const normalizedProgram = resolve(rawProgram);
        if (!/^\/(?:usr\/|bin\/|sbin\/|opt\/|nix\/)/.test(normalizedProgram)) {
          inspectScriptFile(head, state, depth, false, scriptPiped);
        }
      } else {
        inspectScriptFile(head, state, depth, false, scriptPiped);
      }
    }
  };

  const walkSimpleCommand = (node: CommandNode, state: WalkState, depth: number, pipedStdin = false): void => {
    inspectWordsForSubstitutions(node.assignments, state, depth);
    inspectWordsForSubstitutions(node.words, state, depth);
    for (const r of node.redirects) {
      inspectWordsForSubstitutions([r.target], state, depth);
    }
    if (node.words.length > 0) {
      const opts: {
        readonly prefixAssignments?: readonly ShellWord[] | undefined;
        readonly pipedStdin?: boolean | undefined;
      } = {
        ...(node.assignments.length > 0 ? { prefixAssignments: node.assignments } : {}),
        ...(pipedStdin ? { pipedStdin: true } : {}),
      };
      walkProgramWords(
        node.words,
        node.redirects,
        state,
        depth,
        Object.keys(opts).length > 0 ? opts : undefined,
      );
    } else if (node.assignments.length > 0) {
      // Bare variable assignment (`CDPATH=/foo`, `HOME=/bar`) persists in the current shell.
      applyEnvAssignments(node.assignments, state);
    }
  };

  walkText(
    command,
    {
      cwd: resolve(options.cwd),
      cwdOpaque: false,
      dirStack: [],
      cdpathSet: Boolean(options.env?.['CDPATH']),
      homeMutated: false,
      cwdBuiltinsOpaque: false,
      exportedFunctions: false,
      exitedEarly: false,
      mutations: 0,
      cwdFnMutations: 0,
      fnMutationSeq: new Map(),
      functions: new Map(),
      opaqueFunctions: new Set(),
      pendingConditionalFns: new Set(),
      aliases: new Map(),
      stdinRedirected: false,
      lastpipeEnabled: false,
      pathMutated: false,
      bashEnvWords: [],
    },
    0,
  );

  return {
    programs,
    unreadReasons,
    tooDeep,
    scriptTooLarge,
    reconstructedCommands: [...new Set(reconstructedCommands)],
  };
}
