import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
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
  /** True when dynamic or conditional directory changes (`cd "$D"`, `cd -`, `if ...; then cd ...; fi`) made `cwd` opaque. */
  readonly cwdOpaque?: boolean | undefined;
  /** Prefix environment assignments (`VAR=val`) attached directly to this command invocation. */
  readonly assignments?: readonly string[] | undefined;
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
  readonly assignments: readonly string[];
  readonly binaryExecutables: readonly string[];
}

interface WrapperSpec {
  readonly valueFlags?: ReadonlySet<string> | undefined;
  /** Known-safe boolean long options (`--flag`, no `=val`). Any unrecognized/abbreviated `--...` option fails closed. */
  readonly boolLongFlags?: ReadonlySet<string> | undefined;
  /** Known-safe long options that take an optional `=value` (`--flag` or `--flag=val`, e.g. `xargs --replace[=STR]`). */
  readonly optionalLongFlags?: ReadonlySet<string> | undefined;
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
    valueFlags: flags('-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot'),
    boolLongFlags: flags(
      '--askpass', '--background', '--bell', '--edit', '--help', '--invalid-timestamp', '--kill', '--list',
      '--login', '--non-interactive', '--remove-timestamp', '--reset-timestamp', '--set-home', '--shell',
      '--stdin', '--validate', '--version',
    ),
    optionalLongFlags: flags('--preserve-env'),
    chdirFlags: flags('-D', '--chdir'),
  },
  doas: {
    valueFlags: flags('-u', '-C'),
  },
  env: {
    valueFlags: flags('-u', '--unset', '-a', '--argv0'),
    boolLongFlags: flags('--ignore-environment', '--null', '--debug', '--list-signal-handling', '--help', '--version'),
    optionalLongFlags: flags('--default-signal', '--ignore-signal', '--block-signal'),
    commandFlags: flags('-S', '--split-string'),
    chdirFlags: flags('-C', '--chdir'),
  },
  nohup: {
    boolLongFlags: flags('--help', '--version'),
  },
  nice: {
    valueFlags: flags('-n', '--adjustment'),
    boolLongFlags: flags('--help', '--version'),
  },
  time: {
    valueFlags: flags('-f', '--format', '-o', '--output'),
    boolLongFlags: flags('--portability', '--verbose', '--append', '--quiet', '--help', '--version'),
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
  setsid: {
    boolLongFlags: flags('--ctty', '--fork', '--wait', '--help', '--version'),
  },
  chronic: {},
  unbuffer: {},
  caffeinate: {
    valueFlags: flags('-w', '-t'),
  },
  timeout: {
    valueFlags: flags('-k', '--kill-after', '-s', '--signal'),
    boolLongFlags: flags('--preserve-status', '--foreground', '--verbose', '--help', '--version'),
    positionals: 1,
  },
  flock: {
    valueFlags: flags('-w', '--wait', '--timeout', '-E', '--conflict-exit-code', '--start', '--length'),
    boolLongFlags: flags('--shared', '--exclusive', '--unlock', '--nonblock', '--nb', '--no-fork', '--close', '--verbose', '--help', '--version'),
    commandFlags: flags('-c', '--command'),
    positionals: 1,
  },
  watch: {
    valueFlags: flags('-n', '--interval', '-q', '--equexit', '-s', '--shotsdir'),
    boolLongFlags: flags('--beep', '--color', '--errexit', '--chgexit', '--exec', '--precise', '--no-title', '--no-wrap', '--no-rerun', '--help', '--version'),
    optionalLongFlags: flags('--differences'),
    attachedOptionalFlags: flags('-d'),
  },
  'systemd-run': {
    valueFlags: flags(
      '-p', '--property', '-u', '--unit', '-E', '--setenv', '--uid', '--gid', '--slice', '--description',
      '-H', '--host', '-M', '--machine', '-C', '--capsule', '--expand-environment', '--service-type',
      '--nice', '--root-directory', '--output', '--json', '--job-mode', '--background',
      '--path-property', '--socket-property', '--timer-property',
      '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive', '--on-calendar',
    ),
    boolLongFlags: flags(
      '--user', '--system', '--scope', '--service', '--remain-after-exit', '--send-sighup', '--quiet',
      '--no-block', '--wait', '--pipe', '--pty', '--shell', '--collect', '--same-dir', '--slice-inherit',
      '--no-ask-password', '--help', '--version',
    ),
    chdirFlags: flags('--working-directory'),
  },
  script: {
    valueFlags: flags('-T', '--log-timing', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-E', '--echo', '-m', '--logging-format', '-o', '--output-limit'),
    boolLongFlags: flags('--append', '--return', '--flush', '--force', '--quiet', '--help', '--version'),
    optionalLongFlags: flags('--timing'),
    attachedOptionalFlags: flags('-t'),
    commandFlags: flags('-c', '--command'),
    runsRest: false,
  },
  xargs: {
    valueFlags: flags('-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var'),
    boolLongFlags: flags('--null', '--no-run-if-empty', '--interactive', '--verbose', '--exit', '--open-tty', '--show-limits', '--help', '--version'),
    optionalLongFlags: flags('--replace', '--eof', '--max-lines'),
    attachedOptionalFlags: flags('-i', '-e', '-l'),
  },
  taskset: {
    boolLongFlags: flags('--pid', '--cpu-list', '--all-tasks', '--help', '--version'),
    positionals: 1,
    positionalPattern: /^(?:0x)?[0-9a-fA-F]+$/,
  },
  chrt: {
    valueFlags: flags('-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'),
    boolLongFlags: flags('--batch', '--deadline', '--fifo', '--idle', '--other', '--rr', '--reset-on-fork', '--all-tasks', '--pid', '--verbose', '--max', '--help', '--version'),
    positionals: 1,
    positionalPattern: /^\d+$/,
  },
  ionice: {
    valueFlags: flags('-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'),
    boolLongFlags: flags('--ignore', '--help', '--version'),
  },
  stdbuf: {
    valueFlags: flags('-i', '--input', '-o', '--output', '-e', '--error'),
    boolLongFlags: flags('--help', '--version'),
  },
  strace: {
    valueFlags: flags(
      '-e', '-o', '-p', '-s', '-u', '-P', '-E', '--env',
      '-a', '-b', '-I', '-O', '-S', '-U', '-X',
      '--argv0', '--columns', '--detach-on', '--interruptible', '--overhead', '--output', '--pid',
      '--sort-by', '--string-limit', '--summary-columns', '--trace', '--trace-path', '--user',
      '--signal', '--status', '--decode-pids', '--syscall-limit',
      '--const-print-style', '--summary-sort-by', '--summary-syscall-overhead', '--trace-fds',
      '--read', '--write', '--fault', '--inject', '--raw', '--abbrev', '--silence', '--quiet', '--verbose', '--kvm',
    ),
    boolLongFlags: flags(
      '--follow-forks', '--output-separately', '--instruction-pointer', '--syscall-number',
      '--relative-timestamps', '--syscall-times', '--summary-only', '--summary', '--no-abbrev',
      '--successful-only', '--failed-only', '--seccomp-bpf', '--debug', '--help', '--version',
    ),
    optionalLongFlags: flags(
      '--timestamps', '--decode-fds', '--absolute-timestamps', '--always-show-pid',
      '--daemonize', '--stack-traces', '--strings-in-hex',
    ),
  },
  ltrace: {
    valueFlags: flags(
      '-e', '-o', '-p', '-s', '-u', '-l',
      '-a', '-A', '-D', '--debug', '-F', '-n', '--indent', '-w', '--where', '-x',
      '--config', '--align', '--library', '--output',
    ),
    boolLongFlags: flags('--demangle', '--follow', '--count', '--syscalls', '--no-signals', '--help', '--version'),
  },
  su: {
    valueFlags: flags('-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment'),
    boolLongFlags: flags('--login', '--fast', '--preserve-environment', '--pty', '--help', '--version'),
    commandFlags: flags('-c', '--command', '--session-command'),
    runsRest: false,
  },
  runuser: {
    valueFlags: flags('-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell', '-w', '--whitelist-environment'),
    boolLongFlags: flags('--login', '--fast', '--preserve-environment', '--pty', '--help', '--version'),
    commandFlags: flags('-c', '--command', '--session-command'),
    runsRest: false,
  },
};

/**
 * Returns the canonical value-taking option flags (`valueFlags` + `chdirFlags`) for a known
 * command wrapper so downstream analyzers (`product-reach.ts`, etc.) share a single source of truth.
 */
export function getWrapperValueFlags(wrapper: string): ReadonlySet<string> {
  const spec = WRAPPER_SPECS[wrapper];
  if (!spec) return new Set();
  const out = new Set<string>();
  if (spec.valueFlags) {
    for (const f of spec.valueFlags) out.add(f);
  }
  if (spec.chdirFlags) {
    for (const f of spec.chdirFlags) out.add(f);
  }
  return out;
}

/**
 * Returns the canonical known-safe boolean long options for a known command wrapper.
 */
export function getWrapperBoolLongFlags(wrapper: string): ReadonlySet<string> {
  return WRAPPER_SPECS[wrapper]?.boolLongFlags ?? new Set();
}

/**
 * Returns the canonical known-safe optional-value long options (`--flag` or `--flag=val`) for a known command wrapper.
 */
export function getWrapperOptionalLongFlags(wrapper: string): ReadonlySet<string> {
  return WRAPPER_SPECS[wrapper]?.optionalLongFlags ?? new Set();
}

const SYSTEMD_OPAQUE_TARGET_FLAGS = flags('--root-directory', '-H', '--host', '-M', '--machine', '-C', '--capsule');

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish']);
const SHELL_VALUE_FLAGS = flags('-o', '+o', '-O', '+O', '--rcfile', '--init-file');
const BUN_VALUE_FLAGS = flags(
  '--cwd', '--env-file', '--config', '-F', '--filter', '--shell', '--port',
  '--conditions', '--define', '-d', '--loader', '-l', '--tsconfig-override',
  '--title', '--import-map', '--lock', '--ext', '--cert', '--location', '--seed',
  '--log-level', '--main-fields', '--extension-order', '--jsx-factory',
  '--jsx-fragment', '--jsx-import-source', '--jsx-runtime', '--console-depth',
  '--drop', '--feature', '--install', '--unhandled-rejections',
  '--dns-result-order', '--max-http-header-size', '--cpu-prof-interval',
  '--cpu-prof-name', '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir',
  '--cron-title', '--cron-period', '--v8-flags', '--node-modules-dir',
  '--ca-file', '--tls-cipher-list',
);
const BUNX_BOOL_FLAGS = flags(
  '--bun', '-b', '--yes', '-y', '--no-install', '--silent',
  '--prefer-offline', '--prefer-latest', '-h', '--help', '-v', '-V', '--version',
);
const BUNX_SHORT_BOOL_CHARS = new Set(['b', 'y', 'h', 'v', 'V']);
const NPX_BOOL_FLAGS = flags(
  '-y', '--yes', '-q', '--quiet', '--no-install', '--no',
  '--prefer-online', '--prefer-offline', '--offline', '--ignore-existing',
  '-h', '--help', '-v', '-V', '--version',
);
const NPX_SHORT_BOOL_CHARS = new Set(['y', 'q', 'h', 'v', 'V']);
const NPX_VALUE_FLAGS = flags('--cache', '--userconfig', '--prefix', '--workspace', '-w', '--shell', '--node-arg', '-n');
const BUSYBOX_QUERY_FLAGS = flags('--help', '-h', '--version', '-v', '-V', '--list', '--list-full', '--list-modules');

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
    if (/\bphp\d*(?:\.\d+)?\b/.test(shebang)) return 'php';
    if (/\blua(?:jit)?\b/.test(shebang)) return 'lua';
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell';
  if (lower.endsWith('.py')) return 'python';
  if (
    lower.endsWith('.js')
    || lower.endsWith('.mjs')
    || lower.endsWith('.cjs')
    || lower.endsWith('.jsx')
    || lower.endsWith('.ts')
    || lower.endsWith('.mts')
    || lower.endsWith('.cts')
    || lower.endsWith('.tsx')
  ) {
    return 'javascript';
  }
  if (lower.endsWith('.rb')) return 'ruby';
  if (lower.endsWith('.pl') || lower.endsWith('.pm')) return 'perl';
  if (lower.endsWith('.php')) return 'php';
  if (lower.endsWith('.lua')) return 'lua';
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
  const allAssignments: string[] = [];
  const binaryExecutables: string[] = [];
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

  interface StoredFunction {
    readonly body: readonly ShellNode[];
    readonly redirects: readonly ShellRedirect[];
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
    functions: Map<string, StoredFunction>;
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
    /** Variables declared with the integer attribute (`declare -i` / `typeset -i` / `local -i`) whose assignment RHS is arithmetic-evaluated. */
    integers: Set<string>;
    /** Canonical/lexical paths written earlier in this command so `inspectScriptFile` never trusts stale disk content. */
    writtenPaths: Set<string>;
    /** True when an earlier command/redirect wrote to a dynamic, globbed, archive-extracted, or unresolvable path. */
    opaqueWrite: boolean;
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
    integers: new Set(state.integers),
    writtenPaths: new Set(state.writtenPaths),
    opaqueWrite: state.opaqueWrite,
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
    integers: new Set(),
    writtenPaths: new Set(state.writtenPaths),
    opaqueWrite: state.opaqueWrite,
  });

  const mergeFilesystemWrites = (parent: WalkState, child: WalkState): void => {
    if (child.opaqueWrite) parent.opaqueWrite = true;
    for (const wp of child.writtenPaths) parent.writtenPaths.add(wp);
  };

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
    for (const iv of branch.integers) parent.integers.add(iv);
    mergeFilesystemWrites(parent, branch);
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

  /** Find the index of the assignment `=` outside any balanced `[...]` array subscript. */
  const findAssignmentEquals = (token: string): number => {
    let bDepth = 0;
    for (let i = 0; i < token.length; i += 1) {
      const ch = token[i]!;
      if (ch === '[') bDepth += 1;
      else if (ch === ']') {
        if (bDepth > 0) bDepth -= 1;
      } else if (ch === '=' && bDepth === 0) {
        return i;
      }
    }
    return -1;
  };

  const hasDynamicArithmeticAssignment = (expr: string): boolean =>
    (expr.includes('$') || expr.includes('`'))
    && /(?:\+\+|--|(?<![=!<>])(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(expr);

  const recordArithmeticAssignments = (text: string, targetState: WalkState): void => {
    const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
    const isIdentCont = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
    const recordVar = (v: string): void => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
        allAssignments.push(`${v}=`);
      }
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
        if (node.headerWords) {
          for (const w of node.headerWords) wordsOut.push(w);
        }
        for (const b of node.body) collectAllNodeWords(b, wordsOut, assignsOut);
        for (const r of node.redirects) wordsOut.push(r.target);
        return;
    }
  };

  const scanArraySubscripts = (token: string, rawToken: string | undefined, targetState: WalkState): void => {
    const scanText = (text: string, recordArith: boolean): void => {
      let pos = text.indexOf('[');
      while (pos >= 0) {
        let bDepth = 0;
        let end = -1;
        for (let idx = pos; idx < text.length; idx += 1) {
          if (text[idx] === '[') bDepth += 1;
          else if (text[idx] === ']') {
            bDepth -= 1;
            if (bDepth === 0) {
              end = idx;
              break;
            }
          }
        }
        const inner = end >= 0 ? text.slice(pos + 1, end) : text.slice(pos + 1);
        if (end < 0) {
          markDynamicVarMutation(targetState);
          noteUnread(`Unclosed array subscript in "${text}"`);
        }
        if (recordArith) {
          recordArithmeticAssignments(inner, targetState);
        }
        if (inner.includes('$') || inner.includes('`')) {
          markDynamicVarMutation(targetState);
          noteUnread(`Dynamic array subscript in "${text}"`);
        }
        if (end < 0) break;
        pos = text.indexOf('[', end + 1);
      }
    };
    if (token.includes('[')) {
      scanText(token, true);
    }
    if (rawToken && rawToken !== token && rawToken.includes('[')) {
      scanText(rawToken, false);
    }
  };

  const recordWriteWord = (word: ShellWord | undefined, targetState: WalkState): void => {
    if (!word) {
      targetState.opaqueWrite = true;
      return;
    }
    if (word.built || /[*?[{]/.test(word.value) || /[*?[{]/.test(word.raw)) {
      targetState.opaqueWrite = true;
      return;
    }
    if (
      word.value === '/dev/null'
      || word.value === '/dev/stdout'
      || word.value === '/dev/stderr'
      || word.value === '/dev/tty'
    ) {
      return;
    }
    const classified = classifyShellPath(word, homeDir);
    if (classified.kind === 'opaque-tilde') {
      targetState.opaqueWrite = true;
      return;
    }
    if (classified.kind === 'home' && targetState.homeMutated) {
      targetState.opaqueWrite = true;
      return;
    }
    if (classified.kind === 'relative' && targetState.cwdOpaque) {
      targetState.opaqueWrite = true;
      return;
    }
    const resolved =
      classified.kind === 'home' || classified.kind === 'absolute'
        ? classified.resolved
        : resolve(targetState.cwd, classified.value);
    targetState.writtenPaths.add(resolved);
    try {
      targetState.writtenPaths.add(resolvePathThroughSymlinks(resolved));
    } catch {
      // keep lexical path when target or parent cannot be resolved
    }
  };

  const recordWritePathString = (rawPath: string, targetState: WalkState): void => {
    recordWriteWord({ raw: rawPath, value: rawPath, built: false, substitutions: [] }, targetState);
  };

  const recordWriteRedirects = (redirects: readonly ShellRedirect[], targetState: WalkState): void => {
    for (const r of redirects) {
      const op = r.operator.replace(/^\d+/, '');
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !/^\d/.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        recordWriteWord(r.target, targetState);
      }
    }
  };

  const recordFileWritingProgram = (prog: string, rest: readonly ShellWord[], targetState: WalkState): void => {
    if (prog === 'tee') {
      let afterDash = false;
      for (const w of rest) {
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) targetState.opaqueWrite = true;
          continue;
        }
        if (w.value === '-') continue;
        recordWriteWord(w, targetState);
      }
      return;
    }
    if (prog === 'dd') {
      for (const w of rest) {
        if (w.built) {
          targetState.opaqueWrite = true;
          continue;
        }
        if (w.value.startsWith('of=')) {
          const rawEq = w.raw.indexOf('=');
          recordWriteWord(
            {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(3),
              value: w.value.slice(3),
              built: w.built,
              substitutions: w.substitutions,
            },
            targetState,
          );
        }
      }
      return;
    }
    if (prog === 'cp' || prog === 'mv' || prog === 'install') {
      const CP_VALUE_FLAGS = new Set(['-t', '--target-directory', '-S', '--suffix', '-Z', '-m', '-o', '-g', '-b']);
      let afterDash = false;
      let targetDirWord: ShellWord | undefined;
      const positionals: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value === '-t' || w.value === '--target-directory') {
            targetDirWord = rest[idx + 1];
            if (targetDirWord) idx += 1;
            else targetState.opaqueWrite = true;
            continue;
          }
          if (w.value.startsWith('--target-directory=')) {
            const rawEq = w.raw.indexOf('=');
            targetDirWord = {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice('--target-directory='.length),
              value: w.value.slice('--target-directory='.length),
              built: w.built,
              substitutions: w.substitutions,
            };
            continue;
          }
          if (!w.value.startsWith('--') && w.value.startsWith('-t') && w.value.length > 2) {
            targetDirWord = {
              raw: w.raw.slice(2),
              value: w.value.slice(2),
              built: w.built,
              substitutions: w.substitutions,
            };
            continue;
          }
          if (CP_VALUE_FLAGS.has(w.value)) {
            if (idx + 1 < rest.length) idx += 1;
          }
          continue;
        }
        positionals.push(w);
      }
      if (targetDirWord) {
        if (targetDirWord.built || targetState.cwdOpaque) {
          targetState.opaqueWrite = true;
          return;
        }
        const classifiedDir = classifyShellPath(targetDirWord, homeDir);
        if (classifiedDir.kind === 'opaque-tilde' || (classifiedDir.kind === 'home' && targetState.homeMutated)) {
          targetState.opaqueWrite = true;
          return;
        }
        const resolvedDir =
          classifiedDir.kind === 'home' || classifiedDir.kind === 'absolute'
            ? classifiedDir.resolved
            : resolve(targetState.cwd, classifiedDir.value);
        for (const src of positionals) {
          if (src.built || /[*?[{]/.test(src.value)) {
            targetState.opaqueWrite = true;
          } else {
            recordWritePathString(join(resolvedDir, basename(src.value)), targetState);
          }
        }
      } else if (positionals.length >= 2) {
        const dest = positionals[positionals.length - 1]!;
        recordWriteWord(dest, targetState);
        if (!dest.built && !targetState.cwdOpaque) {
          const classifiedDest = classifyShellPath(dest, homeDir);
          if (classifiedDest.kind !== 'opaque-tilde' && !(classifiedDest.kind === 'home' && targetState.homeMutated)) {
            const resolvedDest =
              classifiedDest.kind === 'home' || classifiedDest.kind === 'absolute'
                ? classifiedDest.resolved
                : resolve(targetState.cwd, classifiedDest.value);
            let destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2;
            if (!destIsDir) {
              try {
                destIsDir = statSync(resolvedDest).isDirectory();
              } catch {
                // ignore
              }
            }
            if (destIsDir) {
              for (const src of positionals.slice(0, -1)) {
                if (src.built || /[*?[{]/.test(src.value)) {
                  targetState.opaqueWrite = true;
                } else {
                  recordWritePathString(join(resolvedDest, basename(src.value)), targetState);
                }
              }
            }
          }
        }
      }
      return;
    }
    if (prog === 'sed') {
      let isInPlace = false;
      let sawScriptOpt = false;
      let afterDash = false;
      const positionals: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value === '--in-place' || w.value.startsWith('--in-place=')) {
            isInPlace = true;
            continue;
          }
          if (w.value === '--expression' || w.value === '--file') {
            sawScriptOpt = true;
            if (w.value === '--file') targetState.opaqueWrite = true;
            if (idx + 1 < rest.length) idx += 1;
            continue;
          }
          if (w.value.startsWith('--expression=') || w.value.startsWith('--file=')) {
            sawScriptOpt = true;
            if (w.value.startsWith('--file=')) targetState.opaqueWrite = true;
            continue;
          }
          if (!w.value.startsWith('--')) {
            for (let j = 1; j < w.value.length; j += 1) {
              const ch = w.value[j]!;
              if (ch === 'i') {
                isInPlace = true;
                break;
              }
              if (ch === 'e' || ch === 'f') {
                sawScriptOpt = true;
                if (ch === 'f') targetState.opaqueWrite = true;
                if (j === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
                break;
              }
            }
          }
          continue;
        }
        positionals.push(w);
      }
      if (isInPlace) {
        const fileOperands = sawScriptOpt ? positionals : positionals.slice(1);
        for (const f of fileOperands) {
          recordWriteWord(f, targetState);
        }
      }
      return;
    }
    if (prog === 'tar' || prog === 'gtar' || prog === 'bsdtar') {
      const first = rest[0];
      if (
        rest.some((w) => w.built)
        || (first && !first.value.startsWith('-') && first.value.includes('x'))
        || rest.some((w) => w.value === '--extract' || w.value === '--get' || (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.includes('x')))
      ) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'unzip') {
      const isReadOnlyUnzip = rest.some((w) => !w.built && (w.value === '-l' || w.value === '-t' || w.value === '-v' || w.value === '-p' || w.value === '-Z'));
      if (!isReadOnlyUnzip) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'patch') {
      const isDryRun = rest.some((w) => !w.built && (w.value === '--dry-run' || w.value === '-C'));
      if (!isDryRun) {
        targetState.opaqueWrite = true;
      }
    }
  };

  const applyEnvAssignments = (assignments: readonly ShellWord[], targetState: WalkState): void => {
    for (const a of assignments) {
      const eq = findAssignmentEquals(a.value);
      const rawEq = findAssignmentEquals(a.raw);
      if (eq <= 0) {
        scanArraySubscripts(a.value, a.raw, targetState);
        // Dynamic `export "$X"` / `declare "$X"` could assign `CDPATH`, `HOME`, `DIRSTACK`, `PATH`, or `BASH_ENV`.
        if (a.built) {
          markDynamicVarMutation(targetState);
        }
        continue;
      }
      // Support `VAR=val`, `VAR+=val`, and array-element `VAR[idx]=val` / `VAR[idx]+=val`.
      const rawName = a.value.slice(0, eq).replace(/\+$/, '');
      const rawLhs = rawEq >= 0 ? a.raw.slice(0, rawEq).replace(/\+$/, '') : a.raw;
      scanArraySubscripts(rawName, rawLhs, targetState);
      const name = stripArraySubscript(rawName);
      const val = a.value.slice(eq + 1);
      // Dynamic LHS (`export "$V=$ws"`, `export "$V=1"`) cannot be statically identified -> mark conservatively.
      if (a.built && !name) {
        markDynamicVarMutation(targetState);
        continue;
      }
      if (name && targetState.integers.has(name)) {
        recordArithmeticAssignments(val, targetState);
        const rawRhs = rawEq >= 0 ? a.raw.slice(rawEq + 1) : '';
        if (a.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || a.substitutions.length > 0)) {
          markDynamicVarMutation(targetState);
          noteUnread(`Dynamic arithmetic assignment to integer variable "${name}"`);
        }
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

  const emitRedirectOnlyProgram = (redirects: readonly ShellRedirect[], state: WalkState): void => {
    if (redirects.length === 0) return;
    const colonWord: ShellWord = { raw: ':', value: ':', built: false, substitutions: [] };
    const redirText = redirects.map((r) => `${r.operator} ${r.target.value}`).join(' ');
    const commandText = `: ${redirText}`;
    const walkedProg: WalkedProgram = {
      program: ':',
      rawProgram: ':',
      programBuilt: false,
      args: [],
      words: [colonWord],
      redirects,
      cwd: state.cwd,
      commandText,
      ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
    };
    programs.push(walkedProg);
    reconstructedCommands.push(commandText);
    visitor?.onProgram?.(walkedProg);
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
            mergeFilesystemWrites(state, bgState);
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
          if (node.commands.length > 1) {
            mergeFilesystemWrites(state, pipeState);
          }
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
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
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
            const arithRaw = [...arithAssigns, ...arithWords].map((w) => w.raw).join(' ');
            if (hasDynamicArithmeticAssignment(arithRaw)) {
              noteUnread(`Dynamic arithmetic assignment "${arithRaw}"`);
            }
          }
        }
        const subState = cloneWalkState(state);
        walkNode(node.body, subState, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        mergeFilesystemWrites(state, subState);
        return;
      }
      case 'brace-group': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
        walkNode(node.body, state, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        return;
      }
      case 'compound': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        const compoundPiped = pipedStdin || hasInputRedirect(node.redirects);
        if (node.headerWords && node.headerWords.length > 0) {
          inspectWordsForSubstitutions(node.headerWords, state, depth);
          // For C-style `for (( i=0, CDPATH=1; ... ))`, scan arithmetic assignments across header clauses;
          // for `for`/`select <var> in ...`, record variable assignments & `CDPATH`/`HOME`/`PATH` mutations.
          if (node.keyword === 'for' || node.keyword === 'select') {
            if (node.arithmeticHeader) {
              recordArithmeticAssignments(node.headerWords.map((w) => w.value).join(' '), state);
              if (node.headerWords.some((w) => w.built)) {
                markDynamicVarMutation(state);
                const headerRaw = node.headerWords.map((w) => w.raw).join(' ');
                if (hasDynamicArithmeticAssignment(headerRaw)) {
                  noteUnread(`Dynamic arithmetic assignment in for-loop header "${headerRaw}"`);
                }
              }
            } else {
              const loopVar = node.headerWords[0]!;
              if (loopVar.built) {
                markDynamicVarMutation(state);
                noteUnread(`Dynamic variable assignment target "${loopVar.value}"`);
              } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(loopVar.value)) {
                allAssignments.push(`${loopVar.value}=`);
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
        if (node.keyword === '[[') {
          const bracketWord: ShellWord = { raw: '[[', value: '[[', built: false, substitutions: [] };
          const headerWords = node.headerWords ?? [];
          const walkedProg: WalkedProgram = {
            program: '[[',
            rawProgram: '[[',
            programBuilt: false,
            args: headerWords.map((w) => w.value),
            words: [bracketWord, ...headerWords],
            redirects: node.redirects,
            cwd: state.cwd,
            commandText: ['[[', ...headerWords.map((w) => w.value), ']]'].join(' '),
            ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
          };
          programs.push(walkedProg);
          reconstructedCommands.push(walkedProg.commandText);
          visitor?.onProgram?.(walkedProg);
          return;
        }
        if (node.keyword === 'function') {
          // Record function definition on current `state` (so subshells / `sh -c` / untaken branches stay isolated!)
          // and walk body on a clone so uncalled bodies are still inspected.
          // Monotonic fail-closed rule: defining ANY cwd-builtin override (`cd`/`pushd`/`popd`/`dirs`/`unset`)
          // permanently marks `cwdBuiltinsOpaque = true` for the rest of this shell so no `unset`/`readonly`/arithmetic
          // trick can ever claim `cd` was cleanly restored.
          if (node.name) {
            state.functions.set(node.name, { body: node.body, redirects: node.redirects });
            state.mutations += 1;
            bumpFnMutation(state, node.name);
            if (CWD_BUILTIN_FN_NAMES.has(node.name)) {
              state.cwdBuiltinsOpaque = true;
            }
          }
          const fnState = cloneWalkState(state);
          emitRedirectOnlyProgram(node.redirects, fnState);
          const fnPiped = hasInputRedirect(node.redirects);
          for (const child of node.body) {
            walkNode(child, fnState, depth + 1, fnPiped);
          }
          return;
        }
        // Conditional / looping compound commands (`if`/`while`/`until`/`for`/`case`):
        // emit compound-level redirections in the outer `state` before walking branches, then
        // walk each branch on a cloned state; if any branch mutates `cwd`/`dirStack`/`functions`, mark subsequent
        // branches and the parent `state` opaque so unexecuted branches cannot poison parent `cwd`.
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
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
          // For loops (`for`/`select`/`while`/`until`), iteration 2+ runs the condition and earlier body
          // statements in the mutated directory from iteration 1: re-walk with `cwdOpaque = true`.
          if (node.keyword === 'for' || node.keyword === 'select' || node.keyword === 'while' || node.keyword === 'until') {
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
          allAssignments.push(`${varName}=`);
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
            if (hasDynamicArithmeticAssignment(arithBody)) {
              noteUnread(`Dynamic arithmetic assignment in "$(( ${arithBody.trim()} ))"`);
            }
          }
          searchFrom = close + 1;
        }
      }
      const isWriteProcSub = w.raw.startsWith('>(') || /\s>\(/.test(w.raw);
      for (const sub of w.substitutions) {
        const subState = cloneWalkState(state);
        walkText(sub, subState, depth + 1, isWriteProcSub);
        mergeFilesystemWrites(state, subState);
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
    forcedLanguage?: string,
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
    if (state.opaqueWrite) {
      noteUnread(`Script "${word.value}" executed after opaque file write in the same command`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    let realResolved = resolved;
    try {
      realResolved = resolvePathThroughSymlinks(resolved);
    } catch {
      // keep lexical path if not yet resolvable
    }
    if (state.writtenPaths.has(resolved) || state.writtenPaths.has(realResolved)) {
      noteUnread(`Script "${word.value}" was modified earlier in the same command`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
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
      } else if (readRes.reason.startsWith('Binary executable:')) {
        if (!binaryExecutables.includes(resolved)) {
          binaryExecutables.push(resolved);
        }
      } else {
        noteUnread(readRes.reason);
      }
      return;
    }
    // `source`/`.` and shell interpreter invocations (`sh`/`bash`/`--rcfile`) ALWAYS execute the file as shell commands regardless of extension (`.py`, `.js`, `.ts`, etc.).
    const lang = propagateCwd || forceShell
      ? 'shell'
      : (forcedLanguage ?? detectScriptLanguage(resolved, readRes.content));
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

  const splitSystemdEnvValues = (raw: string): string[] => {
    const out: string[] = [];
    let buf = '';
    let hasToken = false;
    let quote: '' | "'" | '"' = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (quote) {
        if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
          buf += raw[i + 1]!;
          i += 1;
          continue;
        }
        if (ch === quote) {
          quote = '';
          continue;
        }
        buf += ch;
        continue;
      }
      if (ch === '\\' && i + 1 < raw.length) {
        buf += raw[i + 1]!;
        hasToken = true;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        hasToken = true;
        continue;
      }
      if (/\s/.test(ch)) {
        if (hasToken) {
          out.push(buf);
          buf = '';
          hasToken = false;
        }
        continue;
      }
      buf += ch;
      hasToken = true;
    }
    if (hasToken) out.push(buf);
    return out;
  };

  const recordWrapperEnvWord = (envWord: ShellWord, targetState: WalkState): void => {
    if (envWord.value.includes('=')) {
      allAssignments.push(envWord.value);
    }
    applyEnvAssignments([envWord], targetState);
  };

  const SYSTEMD_DANGEROUS_PROPERTIES: ReadonlySet<string> = new Set([
    'environmentfile',
    'rootdirectory',
    'rootimage',
    'execstart',
    'execstartpre',
    'execstartpost',
    'execcondition',
    'execstop',
    'execstoppost',
    'execreload',
    'execsearchpath',
    'loadcredential',
    'loadcredentialencrypted',
    'importcredential',
    'mountimages',
    'extensionimages',
    'extensiondirectories',
    'temporaryfilesystem',
    'execpaths',
  ]);
  const SYSTEMD_PATH_PROPERTIES: ReadonlySet<string> = new Set([
    'bindpaths',
    'bindreadonlypaths',
    'readwritepaths',
    'readonlypaths',
  ]);

  const normalizeSystemdWorkingDirWord = (word: ShellWord): ShellWord => {
    const strippedVal = word.value.startsWith('-') ? word.value.slice(1) : word.value;
    const strippedRaw = word.raw.startsWith('-') ? word.raw.slice(1) : word.raw;
    // systemd itself expands leading `~` in `WorkingDirectory=` / `--working-directory` even inside shell quotes.
    if (strippedVal.startsWith('~')) {
      return {
        raw: strippedVal,
        value: strippedVal,
        built: word.built,
        substitutions: word.substitutions,
      };
    }
    return {
      raw: strippedRaw,
      value: strippedVal,
      built: word.built,
      substitutions: word.substitutions,
    };
  };

  const inspectSystemdProperty = (propWord: ShellWord, targetState: WalkState): void => {
    const eqIdx = propWord.value.indexOf('=');
    const propName = eqIdx >= 0 ? propWord.value.slice(0, eqIdx) : '';
    const propKey = propName.toLowerCase();
    const propVal = eqIdx >= 0 ? propWord.value.slice(eqIdx + 1) : '';
    if (propKey === 'environment') {
      for (const token of splitSystemdEnvValues(propVal)) {
        if (token.includes('=')) {
          allAssignments.push(token);
        }
        applyEnvAssignments(
          [{ raw: token, value: token, built: propWord.built, substitutions: propWord.substitutions }],
          targetState,
        );
      }
      if (propWord.built) {
        targetState.cwdOpaque = true;
        targetState.mutations += 1;
      }
      return;
    }
    if (SYSTEMD_DANGEROUS_PROPERTIES.has(propKey)) {
      noteUnread(`systemd-run uses restricted unit property "${propName}"`);
      targetState.cwdOpaque = true;
      targetState.mutations += 1;
      return;
    }
    if (SYSTEMD_PATH_PROPERTIES.has(propKey)) {
      if (propWord.built) {
        noteUnread(`systemd-run uses dynamic path property "${propWord.value}"`);
        targetState.cwdOpaque = true;
        targetState.mutations += 1;
      }
      return;
    }
    if (propWord.built) {
      targetState.cwdOpaque = true;
      targetState.mutations += 1;
      return;
    }
    if (propKey !== 'workingdirectory') return;
    const rawIdx = propWord.raw.indexOf('=');
    const dirWord = normalizeSystemdWorkingDirWord({
      raw: rawIdx >= 0 ? propWord.raw.slice(rawIdx + 1) : propVal,
      value: propVal,
      built: propWord.built,
      substitutions: propWord.substitutions,
    });
    applyDirectoryChange(targetState, dirWord, false);
  };

  /**
   * Split GNU `env -S` / `--split-string` directly into argv `ShellWord`s:
   * handles `\_` (space), `\c` (stop), `\t`/`\n`/`\r`/`\f`/`\v`, `'...'`, `"..."`, and literal
   * backslash escapes (`\'`, `\"`, `\#`, `\$`, `\\`) without feeding decoded quotes back through shell syntax parsing.
   */
  const splitGnuEnvString = (
    raw: string,
  ): { readonly words: ShellWord[]; readonly dynamic: boolean; readonly unclosed: boolean } => {
    const out: ShellWord[] = [];
    let buf = '';
    let hasToken = false;
    let tokenBuilt = false;
    let dynamic = false;
    let quote: '' | "'" | '"' = '';
    let stoppedByBackslashC = false;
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
      if (quote === "'") {
        if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === "'" || raw[i + 1] === '\\')) {
          buf += raw[i + 1]!;
          i += 1;
          continue;
        }
        if (ch === "'") {
          quote = '';
          continue;
        }
        buf += ch;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < raw.length) {
          const next = raw[i + 1]!;
          if (next === 'c') {
            stoppedByBackslashC = true;
            break;
          }
          if (next === '_' || next === 's') buf += ' ';
          else if (next === 't') buf += '\t';
          else if (next === 'n') buf += '\n';
          else if (next === 'r') buf += '\r';
          else if (next === 'f') buf += '\f';
          else if (next === 'v') buf += '\v';
          else buf += next;
          i += 1;
          continue;
        }
        if (ch === '$' && raw[i + 1] === '{') {
          dynamic = true;
          tokenBuilt = true;
        }
        if (ch === '"') {
          quote = '';
          continue;
        }
        buf += ch;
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
        if (next === 't') buf += '\t';
        else if (next === 'n') buf += '\n';
        else if (next === 'r') buf += '\r';
        else if (next === 'f') buf += '\f';
        else if (next === 'v') buf += '\v';
        else buf += next;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        hasToken = true;
        quote = ch;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        dynamic = true;
        tokenBuilt = true;
      }
      hasToken = true;
      buf += ch;
    }
    flush();
    return { words: out, dynamic, unclosed: !stoppedByBackslashC && quote !== '' };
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
      const split = splitGnuEnvString(cmdWord.value);
      if (split.unclosed) {
        noteUnread('env -S split-string has an unclosed quote');
      }
      if (split.dynamic) {
        noteUnread('env -S split-string contains dynamic variable expansion');
      }
      if (split.words.length === 0) {
        noteUnread('env -S command has empty split-string');
        return;
      }
      walkProgramWords(
        [{ raw: 'env', value: 'env', built: false, substitutions: [] }, ...split.words],
        [],
        targetState,
        depth + 1,
        pipedStdin ? { pipedStdin: true } : undefined,
      );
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
    const definedFn = !bypassFunctions && !head.built ? state.functions.get(rawProgram) : undefined;
    if (definedFn) {
      const walkedFn: WalkedProgram = {
        program: prog,
        rawProgram,
        programBuilt: head.built,
        args,
        words,
        redirects,
        cwd: state.cwd,
        commandText,
        ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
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
      if (definedFn.redirects.length > 0) {
        inspectRedirectsForSubstitutions(definedFn.redirects, state, depth + 1);
        recordWriteRedirects(definedFn.redirects, state);
        emitRedirectOnlyProgram(definedFn.redirects, state);
      }
      const fnPipedStdin =
        optionsWalk?.pipedStdin === true
        || hasInputRedirect(redirects)
        || hasInputRedirect(definedFn.redirects);
      for (const child of definedFn.body) {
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

    recordFileWritingProgram(prog, rest, state);

    // Track `export`/`declare`/`typeset`/`local`/`readonly`/`unset`/`printf -v`/`read`/`mapfile`/`readarray`/`getopts` mutations
    const recordTargetVar = (w: ShellWord | undefined): void => {
      if (!w) return;
      if (w.built) {
        markDynamicVarMutation(state);
        noteUnread(`Dynamic variable assignment target "${w.value}"`);
        return;
      }
      scanArraySubscripts(w.value, w.raw, state);
      const baseName = stripArraySubscript(w.value);
      if (baseName) {
        allAssignments.push(`${baseName}=`);
      }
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
      let hasI = false;
      let hasDynamicOpt = false;
      let afterOpts = false;
      const acceptsPlusOpts = prog === 'declare' || prog === 'typeset' || prog === 'local';
      const operandWords: ShellWord[] = [];
      for (const w of rest) {
        if (!afterOpts && (w.value === '--' || w.value === '-')) { afterOpts = true; continue; }
        if (!afterOpts && w.built) {
          hasDynamicOpt = true;
          operandWords.push(w);
          continue;
        }
        if (!afterOpts && (acceptsPlusOpts ? /^[+-][A-Za-z]+$/ : /^-[A-Za-z]+$/).test(w.value)) {
          if (w.value.startsWith('-')) {
            if (w.value.includes('f')) hasF = true;
            if (w.value.includes('x')) hasX = true;
            if (w.value.includes('n')) hasN = true;
            if (w.value.includes('i')) hasI = true;
          } else if (w.value.includes('i')) {
            hasI = false;
          }
          continue;
        }
        afterOpts = true;
        operandWords.push(w);
      }
      if ((prog === 'export' && (hasF || hasDynamicOpt)) || ((prog === 'declare' || prog === 'typeset') && ((hasF && hasX) || hasDynamicOpt))) {
        state.exportedFunctions = true;
        state.mutations += 1;
      }
      if ((prog === 'declare' || prog === 'typeset' || prog === 'local') && (hasN || hasDynamicOpt)) {
        markDynamicVarMutation(state);
      }
      if (acceptsPlusOpts && hasI) {
        for (const w of operandWords) {
          const eq = findAssignmentEquals(w.value);
          const lhs = (eq >= 0 ? w.value.slice(0, eq) : w.value).replace(/\+$/, '');
          const varName = stripArraySubscript(lhs);
          if (varName) {
            state.integers.add(varName);
            state.mutations += 1;
          }
        }
      }
      applyEnvAssignments(operandWords, state);
    } else if (prog === 'let') {
      for (const w of rest) {
        if (w.built) {
          markDynamicVarMutation(state);
          noteUnread(`let evaluates dynamic arithmetic expression "${w.value}"`);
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
          noteUnread(`Dynamic variable assignment target "${w.value}"`);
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
      for (let pi = 0; pi < rest.length; pi += 1) {
        const w = rest[pi]!;
        if (w.value === '--') break;
        if (w.built) {
          markDynamicVarMutation(state);
          noteUnread(`printf uses dynamic option "${w.value}"`);
          continue;
        }
        if (w.value === '-v' || (w.value.startsWith('-v') && w.value.length > 2)) {
          const isSeparate = w.value === '-v';
          const varWord = isSeparate ? rest[pi + 1] : { ...w, value: w.value.slice(2), raw: w.raw.slice(2) };
          if (!varWord) {
            markDynamicVarMutation(state);
            noteUnread('printf -v missing variable target');
          } else {
            recordTargetVar(varWord);
            if (isSeparate) pi += 1;
          }
          continue;
        }
        if (w.value.startsWith('-') && w.value.length > 1) {
          continue;
        }
        break;
      }
    } else if (prog === 'getopts') {
      let gi = 0;
      if (rest[gi]?.value === '--') gi += 1;
      const targetWord = rest[gi + 1];
      if (targetWord) {
        recordTargetVar(targetWord);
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
        scanArraySubscripts(w.value, w.raw, state);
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
        if (w.built) {
          noteUnread('alias uses dynamic definition');
          state.mutations += 1;
        }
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
      ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
      ...(optionsWalk?.prefixAssignments?.length
        ? { assignments: optionsWalk.prefixAssignments.map((w) => w.value) }
        : {}),
    };
    programs.push(walked);
    reconstructedCommands.push(commandText);
    visitor?.onProgram?.(walked);

    // If the program word itself is built dynamically (e.g. `"$CMD"` or `/${X}/sh`), ALWAYS mark unread BEFORE early returns!
    if (head.built) {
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
      } else if (optionsWalk?.pipedStdin || state.stdinRedirected || hasInputRedirect(redirects)) {
        noteUnread('eval receives dynamic command arguments from stdin/wrapper');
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
      let fishRanCommand = false;
      const runFishCommandWord = (flagLabel: string, cmdWord: ShellWord | undefined, isMainCommand: boolean): void => {
        if (isMainCommand) fishRanCommand = true;
        if (!cmdWord) {
          noteUnread(`fish ${flagLabel} option has no command text`);
          return;
        }
        if (cmdWord.built) {
          noteUnread(`fish ${flagLabel} executes dynamic command "${cmdWord.value}"`);
        }
        walkText(cmdWord.value, subShellState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
      };
      while (i < rest.length) {
        const w = rest[i]!;
        // In POSIX `sh` and `bash`, BOTH `--` and standalone `-` terminate option processing!
        if (w.value === '--' || w.value === '-') {
          if (w.value === '-') sawStdinFlag = true;
          i += 1;
          break;
        }
        // Standalone `+` is accepted by `bash`/`sh` as an empty `+`-flag and continues option parsing.
        if (w.value === '+') {
          i += 1;
          continue;
        }
        // Handle `fish` `--command`, `--command=...`, `--init-command`, `--init-command=...`, `-C`, `-c`
        if (prog === 'fish') {
          if (w.value === '--init-command' || w.value === '--command') {
            const isMain = w.value === '--command';
            const cmdWord = rest[i + 1];
            runFishCommandWord(w.value, cmdWord, isMain);
            i += cmdWord ? 2 : 1;
            continue;
          }
          if (w.value.startsWith('--init-command=') || w.value.startsWith('--command=')) {
            const eq = w.value.indexOf('=');
            const rawEq = w.raw.indexOf('=');
            const flagLabel = w.value.slice(0, eq);
            runFishCommandWord(
              flagLabel,
              {
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
                value: w.value.slice(eq + 1),
                built: w.built,
                substitutions: w.substitutions,
              },
              flagLabel === '--command',
            );
            i += 1;
            continue;
          }
          if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
            let handledFishShort = false;
            for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
              const ch = w.value[cIdx]!;
              if (ch === 'C' || ch === 'c') {
                const rem = w.value.slice(cIdx + 1);
                if (rem.length > 0) {
                  runFishCommandWord(
                    `-${ch}`,
                    {
                      raw: w.raw.slice(cIdx + 1),
                      value: rem,
                      built: w.built,
                      substitutions: w.substitutions,
                    },
                    ch === 'c',
                  );
                  i += 1;
                } else {
                  const cmdWord = rest[i + 1];
                  runFishCommandWord(`-${ch}`, cmdWord, ch === 'c');
                  i += cmdWord ? 2 : 1;
                }
                handledFishShort = true;
                break;
              }
            }
            if (handledFishShort) continue;
          }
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
        } else if (optionsWalk?.pipedStdin || state.stdinRedirected || hasInputRedirect(redirects)) {
          noteUnread(`${prog} -c receives command argument dynamically from stdin/wrapper`);
        }
      } else if (fishRanCommand && !sawStdinFlag) {
        mergeFilesystemWrites(state, subShellState);
        return;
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
            } else if (op === '<<<') {
              if (redir.target.built) {
                noteUnread(`${prog} reads commands from dynamic here-string (<<<)`);
              }
              if (redir.target.value.trim()) {
                walkText(redir.target.value, subShellState, depth + 1);
              }
            } else if (op.startsWith('<<') || op === '<&') {
              noteUnread(`${prog} reads commands from here-document/here-string/fd redirect (${redir.operator})`);
            }
          }
        }
      }
      mergeFilesystemWrites(state, subShellState);
      return;
    }

    // 4. `busybox <applet> ...` (separate child process -> isolated child state with prefix assignments & pipedStdin)
    if (prog === 'busybox' && rest.length > 0) {
      if (rest.every((w) => !w.built && BUSYBOX_QUERY_FLAGS.has(w.value))) {
        return;
      }
      const busyboxState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, busyboxState);
      }
      let appletIdx = 0;
      while (appletIdx < rest.length) {
        const w = rest[appletIdx]!;
        if (w.built) break;
        if (w.value === '--') {
          appletIdx += 1;
          break;
        }
        if (!w.value.startsWith('-') || w.value === '-') break;
        noteUnread(`busybox uses unrecognized leading option "${w.value}"`);
        appletIdx += 1;
      }
      const appletTail = rest.slice(appletIdx);
      if (appletTail.length > 0) {
        walkProgramWords(
          appletTail,
          redirects,
          busyboxState,
          depth + 1,
          optionsWalk?.pipedStdin ? { pipedStdin: true } : undefined,
        );
      }
      return;
    }

    // 4b. `bunx` / `bun exec` / `bun x` / `bun run` unwrapping (honoring `--cwd` and skipping JS/TS file targets)
    if (prog === 'bunx' || prog === 'bun') {
      const scanBunOptions = (
        args: readonly ShellWord[],
        targetState: WalkState,
        mode: 'bun' | 'bunx',
      ): {
        readonly index: number;
        readonly sawEvalFlag: boolean;
        readonly sawPackageFlag: boolean;
        readonly unknownOption: string | undefined;
        readonly sawDynamicOption: boolean;
      } => {
        let at = 0;
        let sawPackageFlag = false;
        let unknownOption: string | undefined;
        let sawDynamicOption = false;
        while (at < args.length) {
          const arg = args[at]!;
          if (arg.value.startsWith('--cwd=')) {
            const rawEq = arg.raw.indexOf('=');
            applyDirectoryChange(
              targetState,
              {
                raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice('--cwd='.length),
                value: arg.value.slice('--cwd='.length),
                built: arg.built,
                substitutions: arg.substitutions,
              },
              true,
            );
            at += 1;
            continue;
          }
          if (arg.built) {
            if (mode === 'bunx') sawDynamicOption = true;
            break;
          }
          if (arg.value === '--') {
            at += 1;
            break;
          }
          if (!arg.value.startsWith('-') || arg.value === '-') break;
          if (arg.value === '--cwd') {
            const target = args[at + 1];
            if (target) {
              applyDirectoryChange(targetState, target);
            } else {
              targetState.cwdOpaque = true;
            }
            at += target ? 2 : 1;
            continue;
          }
          if (mode === 'bunx') {
            if (arg.value === '-p' || arg.value === '--package') {
              sawPackageFlag = true;
              at += at + 1 < args.length ? 2 : 1;
              continue;
            }
            if (arg.value.startsWith('--package=') || /^-p./.test(arg.value)) {
              sawPackageFlag = true;
              at += 1;
              continue;
            }
            if (!arg.value.startsWith('--') && arg.value.length > 2) {
              let matchedCluster = false;
              let clusterUnknown = false;
              for (let k = 1; k < arg.value.length; k += 1) {
                const ch = arg.value[k]!;
                if (ch === 'p') {
                  sawPackageFlag = true;
                  matchedCluster = true;
                  at += k === arg.value.length - 1 && at + 1 < args.length ? 2 : 1;
                  break;
                }
                if (!BUNX_SHORT_BOOL_CHARS.has(ch)) {
                  clusterUnknown = true;
                  unknownOption ??= arg.value;
                  break;
                }
              }
              if (matchedCluster) continue;
              if (clusterUnknown) {
                at += 1;
                continue;
              }
              at += 1;
              continue;
            }
            if (!arg.value.includes('=') && BUN_VALUE_FLAGS.has(arg.value)) {
              at += at + 1 < args.length ? 2 : 1;
              continue;
            }
            if (arg.value.startsWith('--') && arg.value.includes('=')) {
              at += 1;
              continue;
            }
            if (BUNX_BOOL_FLAGS.has(arg.value)) {
              at += 1;
              continue;
            }
            unknownOption ??= arg.value;
            at += 1;
            continue;
          }
          if (
            arg.value === '-e'
            || arg.value === '-p'
            || arg.value === '-r'
            || arg.value === '--eval'
            || arg.value === '--print'
            || arg.value === '--require'
            || arg.value === '--import'
            || arg.value === '--preload'
            || arg.value === '--loader'
            || arg.value === '--experimental-loader'
            || arg.value.startsWith('--eval=')
            || arg.value.startsWith('--print=')
            || arg.value.startsWith('--require=')
            || arg.value.startsWith('--import=')
            || arg.value.startsWith('--preload=')
            || arg.value.startsWith('--loader=')
            || arg.value.startsWith('--experimental-loader=')
            || (!arg.value.startsWith('--') && /^-[A-Za-z]*[epr]/.test(arg.value))
          ) {
            return { index: at, sawEvalFlag: true, sawPackageFlag: false, unknownOption, sawDynamicOption };
          }
          if (!arg.value.includes('=') && BUN_VALUE_FLAGS.has(arg.value)) {
            at += at + 1 < args.length ? 2 : 1;
            continue;
          }
          at += 1;
        }
        return { index: at, sawEvalFlag: false, sawPackageFlag, unknownOption, sawDynamicOption };
      };

      const bunState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, bunState);
      }
      const bunPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      if (prog === 'bunx') {
        const scanned = scanBunOptions(rest, bunState, 'bunx');
        if (scanned.unknownOption) {
          noteUnread(`bunx uses unrecognized option "${scanned.unknownOption}"`);
        }
        if (scanned.sawDynamicOption) {
          noteUnread('bunx uses dynamic option before command');
        }
        const tail = rest.slice(scanned.index);
        if (tail.length === 0) {
          if (bunPiped) noteUnread('bunx receives command from standard input');
          return;
        }
        walkProgramWords(tail, redirects, bunState, depth + 1, {
          externalExec: true,
          ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
        });
        return;
      }
      const beforeVerb = scanBunOptions(rest, bunState, 'bun');
      const verbWord = beforeVerb.sawEvalFlag ? undefined : rest[beforeVerb.index];
      if (verbWord && !verbWord.built) {
        const verb = verbWord.value;
        const afterVerb = rest.slice(beforeVerb.index + 1);
        if (verb === 'exec') {
          const afterExec = scanBunOptions(afterVerb, bunState, 'bun');
          if (afterExec.sawEvalFlag) {
            noteUnread('bun exec uses inline evaluation or preload option');
            return;
          }
          const tail = afterVerb.slice(afterExec.index);
          if (tail.length === 0) {
            if (bunPiped) noteUnread('bun exec receives command from standard input');
            return;
          }
          if (tail.some((w) => w.built)) {
            noteUnread('bun exec executes dynamic command');
          }
          walkText(tail.map((w) => w.value).join(' '), bunState, depth + 1, bunPiped);
          return;
        }
        if (verb === 'x') {
          const afterX = scanBunOptions(afterVerb, bunState, 'bunx');
          if (afterX.unknownOption) {
            noteUnread(`bun x uses unrecognized option "${afterX.unknownOption}"`);
          }
          if (afterX.sawDynamicOption) {
            noteUnread('bun x uses dynamic option before command');
          }
          const tail = afterVerb.slice(afterX.index);
          if (tail.length === 0) {
            if (bunPiped) noteUnread('bun x receives command from standard input');
            return;
          }
          walkProgramWords(tail, redirects, bunState, depth + 1, {
            externalExec: true,
            ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
          });
          return;
        }
        if (verb === 'run') {
          const afterRun = scanBunOptions(afterVerb, bunState, 'bun');
          if (afterRun.sawEvalFlag) {
            noteUnread('bun run uses inline evaluation or preload option');
            return;
          }
          const tail = afterVerb.slice(afterRun.index);
          if (tail.length === 0) {
            if (bunPiped) noteUnread('bun run receives command from standard input');
            return;
          }
          const target = tail[0]!;
          if (target.built || /\.[cm]?[jt]sx?$/.test(target.value) || target.value.includes('/')) {
            inspectScriptFile(target, bunState, depth, false, bunPiped, false, 'javascript');
            return;
          }
          walkProgramWords(tail, redirects, bunState, depth + 1, {
            externalExec: true,
            ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
          });
          return;
        }
      }
    }

    // 4c. `npx` unwrapping (supporting `-c`/`--call`, `-p`/`--package`, `-y`/`--yes`, `-q`/`--quiet`, `--no-install`, `--`)
    if (prog === 'npx') {
      const npxState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, npxState);
      }
      const npxPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      const callCommands: ShellWord[] = [];
      let at = 0;
      while (at < rest.length) {
        const arg = rest[at]!;
        if (arg.built) {
          noteUnread(`npx uses dynamic option "${arg.value}"`);
          break;
        }
        if (arg.value === '--') {
          at += 1;
          break;
        }
        if (!arg.value.startsWith('-') || arg.value === '-') break;
        if (arg.value === '-c' || arg.value === '--call') {
          const cmdWord = rest[at + 1];
          if (cmdWord) {
            callCommands.push(cmdWord);
          } else {
            noteUnread(`npx ${arg.value} option has no command text`);
          }
          at += cmdWord ? 2 : 1;
          continue;
        }
        if (arg.value.startsWith('--call=')) {
          const rawEq = arg.raw.indexOf('=');
          callCommands.push({
            raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice('--call='.length),
            value: arg.value.slice('--call='.length),
            built: arg.built,
            substitutions: arg.substitutions,
          });
          at += 1;
          continue;
        }
        if (arg.value === '-p' || arg.value === '--package') {
          at += at + 1 < rest.length ? 2 : 1;
          continue;
        }
        if (arg.value.startsWith('--package=') || /^-p./.test(arg.value)) {
          at += 1;
          continue;
        }
        if (arg.value === '--prefix') {
          const target = rest[at + 1];
          if (target) {
            applyDirectoryChange(npxState, target);
          } else {
            npxState.cwdOpaque = true;
          }
          at += target ? 2 : 1;
          continue;
        }
        if (arg.value.startsWith('--prefix=')) {
          const rawEq = arg.raw.indexOf('=');
          applyDirectoryChange(
            npxState,
            {
              raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice('--prefix='.length),
              value: arg.value.slice('--prefix='.length),
              built: arg.built,
              substitutions: arg.substitutions,
            },
            true,
          );
          at += 1;
          continue;
        }
        if (!arg.value.startsWith('--') && arg.value.length > 2) {
          let handledCluster = false;
          let clusterUnknown = false;
          for (let k = 1; k < arg.value.length; k += 1) {
            const ch = arg.value[k]!;
            if (ch === 'c') {
              const rem = arg.value.slice(k + 1);
              if (rem.length > 0) {
                callCommands.push({
                  raw: arg.raw.slice(k + 1),
                  value: rem,
                  built: arg.built,
                  substitutions: arg.substitutions,
                });
                at += 1;
              } else {
                const cmdWord = rest[at + 1];
                if (cmdWord) {
                  callCommands.push(cmdWord);
                } else {
                  noteUnread('npx -c option has no command text');
                }
                at += cmdWord ? 2 : 1;
              }
              handledCluster = true;
              break;
            }
            if (ch === 'p') {
              at += k === arg.value.length - 1 && at + 1 < rest.length ? 2 : 1;
              handledCluster = true;
              break;
            }
            if (!NPX_SHORT_BOOL_CHARS.has(ch)) {
              clusterUnknown = true;
              noteUnread(`npx uses unrecognized option "${arg.value}"`);
              break;
            }
          }
          if (handledCluster) continue;
          if (clusterUnknown) {
            at += 1;
            continue;
          }
          at += 1;
          continue;
        }
        if (!arg.value.includes('=') && NPX_VALUE_FLAGS.has(arg.value)) {
          at += at + 1 < rest.length ? 2 : 1;
          continue;
        }
        if (arg.value.startsWith('--') && arg.value.includes('=')) {
          at += 1;
          continue;
        }
        if (NPX_BOOL_FLAGS.has(arg.value)) {
          at += 1;
          continue;
        }
        noteUnread(`npx uses unrecognized option "${arg.value}"`);
        at += 1;
      }
      if (callCommands.length > 0) {
        for (const cmdWord of callCommands) {
          if (cmdWord.built) {
            noteUnread(`npx -c executes dynamic command "${cmdWord.value}"`);
          }
          walkText(cmdWord.value, npxState, depth + 1, npxPiped);
        }
        return;
      }
      const tail = rest.slice(at);
      if (tail.length === 0) {
        if (npxPiped) noteUnread('npx receives command from standard input');
        return;
      }
      walkProgramWords(tail, redirects, npxState, depth + 1, {
        externalExec: true,
        ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
      });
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
        const split = splitGnuEnvString(cmdWord.value);
        if (split.unclosed) {
          noteUnread('env -S split-string has an unclosed quote');
        }
        if (split.dynamic) {
          noteUnread('env -S split-string contains dynamic variable expansion');
        }
        if (split.words.length === 0) {
          noteUnread('env -S command has empty split-string');
        } else {
          workRest.splice(insertAt, 0, ...split.words);
        }
        if (cmdWord.value.includes("$'") || /[;&|<>`]|\$\(/.test(cmdWord.value)) {
          walkText(cmdWord.value, cloneWalkState(childState), depth + 1);
        }
      };
      let i = 0;
      let consumedPos = 0;
      let activePositionalPattern = spec.positionalPattern;
      let watchExecMode = false;
      let wrapperShellMode = false;
      let systemdOpaqueTarget = false;
      let runuserDirectUser = false;
      let ranCommandFlag = false;
      let sawDoubleDash = false;
      let sawPositionalBeforeDash = false;
      while (i < workRest.length) {
        const w = workRest[i]!;
        if (w.value === '--') {
          sawDoubleDash = true;
          i += 1;
          // GNU `env` and `sudo` still treat `NAME=VALUE` operands AFTER `--` as environment assignments!
          if (prog === 'env' || prog === 'sudo') {
            while (
              i < workRest.length
              && (isEnvAssignmentToken(workRest[i]!.value) || (prog === 'env' && workRest[i]!.value.includes('=')))
            ) {
              recordWrapperEnvWord(workRest[i]!, childState);
              i += 1;
            }
          } else if (prog === 'flock' && spec.positionals && consumedPos < spec.positionals && i < workRest.length) {
            if (workRest[i]!.built) {
              noteUnread(`${prog} uses dynamic positional/option "${workRest[i]!.value}"`);
            }
            consumedPos += 1;
            i += 1;
            // `flock -- /tmp/lock -c 'cmd'` or `flock -- /tmp/lock --command='cmd'`
            if (i < workRest.length && spec.commandFlags) {
              const afterLock = workRest[i]!;
              if (spec.commandFlags.has(afterLock.value)) {
                const cmdWord = workRest[i + 1];
                i += cmdWord ? 2 : 1;
                if (cmdWord) {
                  ranCommandFlag = true;
                  runWrapperCommandFlag(prog, afterLock.value, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
                }
                return;
              }
              const eq = afterLock.value.indexOf('=');
              if (eq > 0 && spec.commandFlags.has(afterLock.value.slice(0, eq))) {
                const flagName = afterLock.value.slice(0, eq);
                const rawEq = afterLock.raw.indexOf('=');
                ranCommandFlag = true;
                runWrapperCommandFlag(
                  prog,
                  flagName,
                  {
                    raw: rawEq >= 0 ? afterLock.raw.slice(rawEq + 1) : afterLock.value.slice(eq + 1),
                    value: afterLock.value.slice(eq + 1),
                    built: afterLock.built,
                    substitutions: afterLock.substitutions,
                  },
                  childState,
                  depth,
                  optionsWalk?.pipedStdin === true || hasInputRedirect(redirects),
                );
                return;
              }
            }
          } else if (spec.positionals && consumedPos < spec.positionals) {
            while (consumedPos < spec.positionals && i < workRest.length) {
              const afterDash = workRest[i]!;
              if (activePositionalPattern && (afterDash.built || !activePositionalPattern.test(afterDash.value))) {
                break;
              }
              if (afterDash.built) {
                noteUnread(`${prog} uses dynamic positional/option "${afterDash.value}"`);
              }
              consumedPos += 1;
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
        if (prog === 'taskset' && !w.built && (w.value === '-c' || w.value === '--cpu-list')) {
          activePositionalPattern = /^[0-9,:-]+$/;
          i += 1;
          continue;
        }
        if (
          !w.built
          && (
            (prog === 'sudo' && (w.value === '-s' || w.value === '--shell' || w.value === '-i' || w.value === '--login'))
            || (prog === 'doas' && w.value === '-s')
            || (prog === 'systemd-run' && (w.value === '-S' || w.value === '--shell'))
          )
        ) {
          wrapperShellMode = true;
          i += 1;
          continue;
        }
        if (
          (prog === 'env' || prog === 'sudo')
          && (isEnvAssignmentToken(w.value) || (prog === 'env' && !w.value.startsWith('-') && w.value.includes('=')))
        ) {
          recordWrapperEnvWord(w, childState);
          i += 1;
          continue;
        }
        if (spec.chdirFlags?.has(w.value)) {
          const dirWord = workRest[i + 1];
          if (dirWord) {
            applyDirectoryChange(
              childState,
              prog === 'systemd-run' ? normalizeSystemdWorkingDirWord(dirWord) : dirWord,
            );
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
            ranCommandFlag = true;
            if (prog === 'env' && (w.value === '-S' || w.value === '--split-string')) {
              spliceEnvSplit(w.value, cmdWord, i);
            } else {
              runWrapperCommandFlag(prog, w.value, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
            }
          } else if (prog === 'env' && (w.value === '-S' || w.value === '--split-string')) {
            noteUnread(`env ${w.value} missing split-string argument`);
          }
          continue;
        }
        if (prog === 'env' && (w.value === '-' || w.value === '-i' || w.value === '--ignore-environment')) {
          childState.homeMutated = true;
          childState.pathMutated = true;
          childState.mutations += 1;
          i += 1;
          continue;
        }
        if (spec.valueFlags?.has(w.value)) {
          const valWord = workRest[i + 1];
          if (prog === 'env' && (w.value === '-u' || w.value === '--unset')) {
            if (!valWord || valWord.built) {
              childState.homeMutated = true;
              childState.pathMutated = true;
              childState.mutations += 1;
            } else if (valWord.value === 'HOME') {
              childState.homeMutated = true;
              childState.mutations += 1;
            } else if (valWord.value === 'PATH') {
              childState.pathMutated = true;
              childState.mutations += 1;
            }
          }
          if (prog === 'runuser' && (w.value === '-u' || w.value === '--user')) {
            runuserDirectUser = true;
          }
          if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(w.value)) {
            noteUnread(`systemd-run uses restricted target option "${w.value}"`);
            childState.cwdOpaque = true;
            childState.mutations += 1;
            systemdOpaqueTarget = true;
          }
          if (prog === 'systemd-run' && valWord && (w.value === '-p' || w.value === '--property')) {
            inspectSystemdProperty(valWord, childState);
          }
          if (
            valWord
            && (
              (prog === 'systemd-run' && (w.value === '-E' || w.value === '--setenv'))
              || (prog === 'strace' && (w.value === '-E' || w.value === '--env'))
            )
          ) {
            recordWrapperEnvWord(valWord, childState);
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
              if (prog === 'env' && shortFlag === '-i') {
                childState.homeMutated = true;
                childState.pathMutated = true;
                childState.mutations += 1;
                continue;
              }
              if (prog === 'taskset' && shortFlag === '-c') {
                activePositionalPattern = /^[0-9,:-]+$/;
              }
              if (
                (prog === 'sudo' && (shortFlag === '-s' || shortFlag === '-i'))
                || (prog === 'doas' && shortFlag === '-s')
                || (prog === 'systemd-run' && shortFlag === '-S')
              ) {
                wrapperShellMode = true;
              }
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
                  ranCommandFlag = true;
                  if (prog === 'env' && shortFlag === '-S') {
                    pendingEnvSplit = { flag: shortFlag, word: cmdWord };
                  } else {
                    runWrapperCommandFlag(prog, shortFlag, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
                  }
                } else if (prog === 'env' && shortFlag === '-S') {
                  noteUnread('env -S missing split-string argument');
                }
                break;
              }
              if (spec.valueFlags?.has(shortFlag)) {
                if (prog === 'runuser' && shortFlag === '-u') {
                  runuserDirectUser = true;
                }
                if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(shortFlag)) {
                  noteUnread(`systemd-run uses restricted target option "${shortFlag}"`);
                  childState.cwdOpaque = true;
                  childState.mutations += 1;
                  systemdOpaqueTarget = true;
                }
                if (remVal.length > 0) {
                  const attachedWord: ShellWord = {
                    raw: w.raw.slice(cIdx + 1),
                    value: remVal,
                    built: w.built,
                    substitutions: w.substitutions,
                  };
                  if (prog === 'systemd-run' && shortFlag === '-p') {
                    inspectSystemdProperty(attachedWord, childState);
                  } else if ((prog === 'systemd-run' || prog === 'strace') && shortFlag === '-E') {
                    recordWrapperEnvWord(attachedWord, childState);
                  } else if (prog === 'env' && shortFlag === '-u') {
                    if (attachedWord.built) {
                      childState.homeMutated = true;
                      childState.pathMutated = true;
                      childState.mutations += 1;
                    } else if (attachedWord.value === 'HOME') {
                      childState.homeMutated = true;
                      childState.mutations += 1;
                    } else if (attachedWord.value === 'PATH') {
                      childState.pathMutated = true;
                      childState.mutations += 1;
                    }
                  }
                } else {
                  const valWord = workRest[i + 1];
                  if (valWord) {
                    if (prog === 'systemd-run' && shortFlag === '-p') {
                      inspectSystemdProperty(valWord, childState);
                    } else if ((prog === 'systemd-run' || prog === 'strace') && shortFlag === '-E') {
                      recordWrapperEnvWord(valWord, childState);
                    } else if (prog === 'env' && shortFlag === '-u') {
                      if (valWord.built) {
                        childState.homeMutated = true;
                        childState.pathMutated = true;
                        childState.mutations += 1;
                      } else if (valWord.value === 'HOME') {
                        childState.homeMutated = true;
                        childState.mutations += 1;
                      } else if (valWord.value === 'PATH') {
                        childState.pathMutated = true;
                        childState.mutations += 1;
                      }
                    }
                    consumedNext = true;
                  } else if (prog === 'env' && shortFlag === '-u') {
                    childState.homeMutated = true;
                    childState.pathMutated = true;
                    childState.mutations += 1;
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
          // Handle `--flag=val` and bare `--flag` strictly via explicit allowlists (fail closed on GNU getopt_long abbreviations!)
          if (w.value.startsWith('--')) {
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
              if (prog === 'runuser' && flagName === '--user') {
                runuserDirectUser = true;
                i += 1;
                continue;
              }
              if (spec.chdirFlags?.has(flagName)) {
                if (prog === 'systemd-run') {
                  applyDirectoryChange(childState, normalizeSystemdWorkingDirWord(valWord), false);
                } else {
                  applyDirectoryChange(childState, valWord, true);
                }
                i += 1;
                continue;
              }
              if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(flagName)) {
                noteUnread(`systemd-run uses restricted target option "${flagName}"`);
                childState.cwdOpaque = true;
                childState.mutations += 1;
                systemdOpaqueTarget = true;
                i += 1;
                continue;
              }
              if (prog === 'systemd-run' && flagName === '--property') {
                inspectSystemdProperty(valWord, childState);
                i += 1;
                continue;
              }
              if ((prog === 'systemd-run' && flagName === '--setenv') || (prog === 'strace' && flagName === '--env')) {
                recordWrapperEnvWord(valWord, childState);
                i += 1;
                continue;
              }
              if (spec.commandFlags?.has(flagName)) {
                i += 1;
                ranCommandFlag = true;
                if (prog === 'env' && flagName === '--split-string') {
                  spliceEnvSplit(flagName, valWord, i);
                } else {
                  runWrapperCommandFlag(prog, flagName, valWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
                }
                continue;
              }
              if (spec.valueFlags?.has(flagName) || spec.optionalLongFlags?.has(flagName)) {
                if (prog === 'env' && flagName === '--unset') {
                  if (valWord.built) {
                    childState.homeMutated = true;
                    childState.pathMutated = true;
                    childState.mutations += 1;
                  } else if (valWord.value === 'HOME') {
                    childState.homeMutated = true;
                    childState.mutations += 1;
                  } else if (valWord.value === 'PATH') {
                    childState.pathMutated = true;
                    childState.mutations += 1;
                  }
                }
                i += 1;
                continue;
              }
              noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
              return;
            }
            if (spec.boolLongFlags?.has(w.value) || spec.optionalLongFlags?.has(w.value)) {
              i += 1;
              continue;
            }
            noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
            return;
          }
          i += 1;
          continue;
        }
        if (spec.positionals && consumedPos < spec.positionals) {
          if (activePositionalPattern && (w.built || !activePositionalPattern.test(w.value))) {
            break;
          }
          if (w.built) {
            noteUnread(`${prog} uses dynamic positional/option "${w.value}"`);
          }
          consumedPos += 1;
          i += 1;
          continue;
        }
        if (activePositionalPattern && consumedPos === 0 && activePositionalPattern.test(w.value)) {
          consumedPos += 1;
          i += 1;
          continue;
        }
        // `runuser -u <user> <cmd...>` executes `<cmd...>` directly instead of taking a positional user!
        if (prog === 'runuser' && runuserDirectUser) {
          break;
        }
        // GNU `getopt_long` permutes flags after positionals for `runsRest: false` wrappers (e.g. `script -q /dev/null -c '...'`):
        // keep scanning for `commandFlags` instead of stopping at `/dev/null`!
        if (spec.runsRest === false) {
          sawPositionalBeforeDash = true;
          if (w.built) {
            noteUnread(`${prog} uses dynamic argument/option "${w.value}"`);
          }
          i += 1;
          continue;
        }
        break;
      }
      if (systemdOpaqueTarget) {
        childState.cwdOpaque = true;
      }
      const inspectWrapperStdinShell = (wrapperName: string, unreadMessage?: string): void => {
        for (const redir of redirects) {
          const op = redir.operator.replace(/^\d+/, '');
          if (op === '<' || op === '<>') {
            inspectScriptFile(redir.target, childState, depth, false, false, true);
          } else if (op === '<<<') {
            if (redir.target.built) {
              noteUnread(`${wrapperName} shell session reads commands from dynamic here-string (<<<)`);
            }
            if (redir.target.value.trim()) {
              walkText(redir.target.value, childState, depth + 1);
            }
          } else if (op.startsWith('<<') || op === '<&') {
            noteUnread(`${wrapperName} shell session reads commands from here-document/fd redirect (${redir.operator})`);
          }
        }
        noteUnread(unreadMessage ?? `${wrapperName} shell session reads commands from standard input`);
      };
      if (prog === 'exec' && i >= workRest.length && hasInputRedirect(redirects)) {
        // Bare `exec < file` / `exec <<< "..."` persistently redirects stdin for the rest of the current shell!
        state.stdinRedirected = true;
        state.mutations += 1;
        return;
      }
      if ((prog === 'sudo' || prog === 'doas' || prog === 'systemd-run') && wrapperShellMode) {
        const tail = workRest.slice(i);
        if (tail.length === 0) {
          inspectWrapperStdinShell(prog);
          return;
        }
        if (tail.some((w) => w.built)) {
          noteUnread(`${prog} shell session executes dynamic command`);
        }
        const shellPiped = optionsWalk?.pipedStdin === true || hasInputRedirect(redirects);
        if (tail.length === 1) {
          walkText(tail[0]!.value, childState, depth + 1, shellPiped);
        } else {
          walkText(
            tail.map((w) => w.value).join(' '),
            cloneWalkState(childState),
            depth + 1,
            shellPiped,
          );
          walkProgramWords(
            tail,
            redirects,
            childState,
            depth + 1,
            { externalExec: true, ...(shellPiped ? { pipedStdin: true } : {}) },
          );
        }
        return;
      }
      // `su root -- -c '...'` / `su -- root -c '...'` passes post-`--` arguments to the user's shell
      if ((prog === 'su' || (prog === 'runuser' && !runuserDirectUser)) && sawDoubleDash && i < workRest.length) {
        let shellArgs = workRest.slice(i);
        if (!sawPositionalBeforeDash && shellArgs.length > 0 && shellArgs[0]!.value === '-') {
          shellArgs = shellArgs.slice(1);
        }
        if (!sawPositionalBeforeDash && shellArgs.length > 0 && !shellArgs[0]!.value.startsWith('-')) {
          shellArgs = shellArgs.slice(1);
        }
        if (shellArgs.length > 0) {
          walkProgramWords(
            [{ raw: 'sh', value: 'sh', built: false, substitutions: [] }, ...shellArgs],
            redirects,
            childState,
            depth + 1,
            { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
          );
          return;
        }
      }
      if ((prog === 'su' || (prog === 'runuser' && !runuserDirectUser)) && !ranCommandFlag) {
        inspectWrapperStdinShell(prog);
        return;
      }
      if (prog === 'script' && !ranCommandFlag && sawDoubleDash && i < workRest.length) {
        walkProgramWords(
          workRest.slice(i),
          redirects,
          childState,
          depth + 1,
          { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
        );
        return;
      }
      if (prog === 'script' && !ranCommandFlag) {
        inspectWrapperStdinShell('script', 'script session without -c reads commands from standard input');
        return;
      }
      const effectiveRunsRest = spec.runsRest !== false || (prog === 'runuser' && runuserDirectUser);
      if (effectiveRunsRest && i < workRest.length) {
        // `watch` executes its command string via `sh -c` unless `-x`/`--exec` is passed
        if (prog === 'watch' && !watchExecMode) {
          const restSlice = workRest.slice(i);
          if (restSlice.some((w) => w.built)) {
            noteUnread('watch executes dynamic command string');
          }
          walkText(restSlice.map((w) => w.value).join(' '), childState, depth + 1);
        } else {
          let forwardedWords: ShellWord[] = workRest.slice(i);
          let xargsForcedPiped = false;
          if (prog === 'xargs') {
            xargsForcedPiped = true;
            // Detect `-I <tok>`, `-I<tok>`, clustered `-0I{}`, `-0I {}`, `-i`, `-i<tok>`, `-0i`, `--replace`, `--replace=<tok>`
            let replaceToken: string | null = null;
            let dynamicReplace = false;
            for (let xi = 0; xi < i; xi += 1) {
              const xw = workRest[xi]!;
              if (xw.value === '--') break;
              if (xw.built) {
                dynamicReplace = true;
                noteUnread('xargs uses dynamic option');
              }
              if (xw.value === '--replace') {
                replaceToken = '{}';
                continue;
              }
              if (xw.value.startsWith('--replace=')) {
                replaceToken = xw.value.slice('--replace='.length) || '{}';
                continue;
              }
              if (xw.value.startsWith('--')) {
                const eq = xw.value.indexOf('=');
                if (eq > 0) {
                  const flagName = xw.value.slice(0, eq);
                  if (!spec.valueFlags?.has(flagName) && !spec.optionalLongFlags?.has(flagName)) {
                    dynamicReplace = true;
                    noteUnread(`xargs uses unrecognized or abbreviated long option "${xw.value}"`);
                  }
                } else if (spec.valueFlags?.has(xw.value)) {
                  if (xi + 1 < i) xi += 1;
                } else if (!spec.boolLongFlags?.has(xw.value) && !spec.optionalLongFlags?.has(xw.value)) {
                  dynamicReplace = true;
                  noteUnread(`xargs uses unrecognized or abbreviated long option "${xw.value}"`);
                }
                continue;
              }
              if (xw.value.startsWith('-') && xw.value.length > 1) {
                for (let ci = 1; ci < xw.value.length; ci += 1) {
                  const sf = `-${xw.value[ci]!}`;
                  const rem = xw.value.slice(ci + 1);
                  if (sf === '-I') {
                    if (rem.length > 0) {
                      replaceToken = rem;
                    } else if (xi + 1 < i) {
                      const tokWord = workRest[xi + 1]!;
                      if (tokWord.built) {
                        dynamicReplace = true;
                        noteUnread('xargs -I uses dynamic replace token');
                      }
                      replaceToken = tokWord.value;
                      xi += 1;
                    }
                    break;
                  }
                  if (sf === '-i') {
                    replaceToken = rem.length > 0 ? rem : '{}';
                    break;
                  }
                  if (spec.attachedOptionalFlags?.has(sf)) {
                    break;
                  }
                  if (spec.valueFlags?.has(sf)) {
                    if (rem.length === 0 && xi + 1 < i) xi += 1;
                    break;
                  }
                }
              }
            }
            if (dynamicReplace) {
              forwardedWords = forwardedWords.map((fw) => ({ ...fw, built: true }));
            } else if (replaceToken) {
              forwardedWords = forwardedWords.map((fw) =>
                fw.value.includes(replaceToken!)
                  ? { ...fw, built: true }
                  : fw,
              );
            } else {
              // Standard `xargs cmd [args...]` appends dynamic stdin tokens as arguments to `cmd`
              forwardedWords = [
                ...forwardedWords,
                { raw: '<xargs-stdin>', value: '', built: true, substitutions: [] },
              ];
            }
          }
          const nextOpts: {
            readonly bypassFunctions?: boolean | undefined;
            readonly prefixAssignments?: readonly ShellWord[] | undefined;
            readonly pipedStdin?: boolean | undefined;
            readonly externalExec?: boolean | undefined;
          } = {
            ...(spec.bypassFunctions ? { bypassFunctions: true } : {}),
            ...(runInSameShell && optionsWalk?.prefixAssignments ? { prefixAssignments: optionsWalk.prefixAssignments } : {}),
            ...(optionsWalk?.pipedStdin || xargsForcedPiped ? { pipedStdin: true } : {}),
            ...(!runInSameShell ? { externalExec: true } : {}),
          };
          walkProgramWords(
            forwardedWords,
            redirects,
            childState,
            depth + 1,
            Object.keys(nextOpts).length > 0 ? nextOpts : undefined,
          );
        }
      }
      if (!runInSameShell) {
        mergeFilesystemWrites(state, childState);
      }
      return;
    }

    // 7b. Inline non-shell interpreter code & local interpreter script files
    //     (`python3 -c '...'`, `node -e '...'`, `bun -e '...'`, `deno --config ... eval '...'`,
    //     `ruby -ne '...'`, `perl -pe '...'`, `php -r/-B/-E/-F/-R '...'`, plus positional scripts
    //     like `python3 ./evil.py`, `node ./evil.js`, `bun ./evil.ts`, `deno run ./evil.ts`)
    const isPythonProg =
      prog === 'python'
      || prog === 'pypy'
      || /^python\d+(?:\.\d+)?t?$/.test(prog)
      || /^pypy\d*(?:\.\d+)?$/.test(prog);
    const isRubyProg = prog === 'ruby' || /^ruby\d+(?:\.\d+)?$/.test(prog);
    const isPerlProg = prog === 'perl' || /^perl\d+(?:\.\d+)?$/.test(prog);
    const isLuaProg = /^lua(?:jit)?\d*(?:\.\d+)?$/.test(prog);
    const isPhpProg = prog === 'php' || /^php\d+(?:\.\d+)?$/.test(prog);
    const isBunOrDenoProg = prog === 'bun' || prog === 'deno';
    const isNodeProg =
      prog === 'node'
      || prog === 'nodejs'
      || prog === 'tsx'
      || prog === 'ts-node'
      || /^node(?:js)?\d+(?:\.\d+)?$/.test(prog);
    const isPwshProg = prog === 'pwsh' || prog === 'powershell';
    const isOsascriptProg = prog === 'osascript';
    const isTclProg = prog === 'tclsh' || prog === 'wish';
    const isRscriptProg = prog === 'rscript';
    const isJuliaProg = prog === 'julia';
    const isGroovyProg = prog === 'groovy';
    const isElixirProg = prog === 'elixir';
    const isErlProg = prog === 'erl';
    const isGuileProg = prog === 'guile';
    const isRacketProg = prog === 'racket';
    const isSwiftProg = prog === 'swift';
    const inlineCodeSpec: {
      readonly lang: string;
      readonly shortChars: ReadonlySet<string>;
      readonly longFlags: ReadonlySet<string>;
      readonly otherValueShorts: ReadonlySet<string>;
      readonly otherValueLongs: ReadonlySet<string>;
      readonly attachedOptionalShorts?: ReadonlySet<string> | undefined;
    } | undefined =
      isPythonProg
        ? {
            lang: 'python',
            shortChars: new Set(['c']),
            longFlags: new Set<string>(),
            otherValueShorts: new Set(['W', 'X', 'm', 'Q']),
            otherValueLongs: new Set<string>(),
          }
        : isNodeProg
          ? {
              lang: 'javascript',
              shortChars: new Set(['e', 'p']),
              longFlags: new Set(['--eval', '--print']),
              otherValueShorts: new Set(['r', 'C']),
              otherValueLongs: new Set([
                '--conditions', '--inspect-port', '--require', '--import', '--loader', '--experimental-loader',
                '--env-file', '--env-file-if-exists', '--input-type', '--title', '--redirect-warnings',
                '--diagnostic-dir', '--max-old-space-size', '--v8-pool-size', '--unhandled-rejections',
                '--dns-result-order', '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
                '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
              ]),
            }
          : isBunOrDenoProg
            ? {
                lang: 'javascript',
                shortChars: new Set(['e', 'p']),
                longFlags: new Set(['--eval', '--print']),
                otherValueShorts: new Set(['r', 'F', 'd', 'l']),
                otherValueLongs: new Set([
                  ...BUN_VALUE_FLAGS,
                  '--require', '--import', '--preload', '--experimental-loader',
                ]),
              }
            : isRubyProg
              ? {
                  lang: 'ruby',
                  shortChars: new Set(['e']),
                  longFlags: new Set<string>(),
                  otherValueShorts: new Set(['I', 'r', 'C', 'E', 'F', 'K']),
                  otherValueLongs: new Set(['--encoding', '--external-encoding', '--internal-encoding']),
                  attachedOptionalShorts: new Set(['x', 'i']),
                }
              : isPerlProg
                ? {
                    lang: 'perl',
                    shortChars: new Set(['e', 'E']),
                    longFlags: new Set<string>(),
                    otherValueShorts: new Set(['I', 'M', 'm', 'F']),
                    otherValueLongs: new Set<string>(),
                    attachedOptionalShorts: new Set(['i', 'x']),
                  }
                : isLuaProg
                  ? {
                      lang: 'lua',
                      shortChars: new Set(['e']),
                      longFlags: new Set<string>(),
                      otherValueShorts: new Set(['l']),
                      otherValueLongs: new Set<string>(),
                    }
                  : isPhpProg
                    ? {
                        lang: 'php',
                        shortChars: new Set(['r', 'B', 'E', 'F', 'R']),
                        longFlags: new Set<string>(),
                        otherValueShorts: new Set(['c', 'd', 'f', 'z']),
                        otherValueLongs: new Set(['--define', '--file', '--php-ini', '--zend-extension']),
                      }
                    : isOsascriptProg
                      ? {
                          lang: 'applescript',
                          shortChars: new Set(['e']),
                          longFlags: new Set<string>(),
                          otherValueShorts: new Set(['l', 's']),
                          otherValueLongs: new Set<string>(),
                        }
                      : isPwshProg
                        ? {
                            lang: 'powershell',
                            shortChars: new Set(['c', 'e']),
                            longFlags: new Set(['--command', '--encodedcommand']),
                            otherValueShorts: new Set(['f']),
                            otherValueLongs: new Set(['--file', '--executionpolicy', '--workingdirectory']),
                          }
                        : isTclProg
                          ? {
                              lang: 'tcl',
                              shortChars: new Set<string>(),
                              longFlags: new Set<string>(),
                              otherValueShorts: new Set<string>(),
                              otherValueLongs: new Set(['--encoding']),
                            }
                          : isRscriptProg
                            ? {
                                lang: 'r',
                                shortChars: new Set(['e']),
                                longFlags: new Set<string>(),
                                otherValueShorts: new Set<string>(),
                                otherValueLongs: new Set<string>(),
                              }
                            : isJuliaProg
                              ? {
                                  lang: 'julia',
                                  shortChars: new Set(['e', 'E']),
                                  longFlags: new Set(['--eval']),
                                  otherValueShorts: new Set(['L', 'p', 't', 'O']),
                                  otherValueLongs: new Set(['--load', '--project', '--procs', '--threads']),
                                }
                              : isGroovyProg
                                ? {
                                    lang: 'groovy',
                                    shortChars: new Set(['e']),
                                    longFlags: new Set<string>(),
                                    otherValueShorts: new Set(['c', 'd', 'l']),
                                    otherValueLongs: new Set(['--encoding', '--classpath']),
                                  }
                                : isElixirProg
                                  ? {
                                      lang: 'elixir',
                                      shortChars: new Set(['e']),
                                      longFlags: new Set(['--eval', '--rpc-eval']),
                                      otherValueShorts: new Set(['r', 'S']),
                                      otherValueLongs: new Set(['--name', '--sname', '--cookie']),
                                    }
                                  : isErlProg
                                    ? {
                                        lang: 'erlang',
                                        shortChars: new Set<string>(),
                                        longFlags: new Set(['--eval']),
                                        otherValueShorts: new Set<string>(),
                                        otherValueLongs: new Set<string>(),
                                      }
                                    : isGuileProg
                                      ? {
                                          lang: 'scheme',
                                          shortChars: new Set(['c']),
                                          longFlags: new Set<string>(),
                                          otherValueShorts: new Set(['e', 'l', 's', 'L']),
                                          otherValueLongs: new Set(['--use-srfi']),
                                        }
                                      : isRacketProg
                                        ? {
                                            lang: 'racket',
                                            shortChars: new Set(['e']),
                                            longFlags: new Set(['--eval']),
                                            otherValueShorts: new Set(['f', 't', 'r', 'l']),
                                            otherValueLongs: new Set(['--load', '--require']),
                                          }
                                        : isSwiftProg
                                          ? {
                                              lang: 'swift',
                                              shortChars: new Set(['e']),
                                              longFlags: new Set<string>(),
                                              otherValueShorts: new Set(['I', 'L', 'F', 'O']),
                                              otherValueLongs: new Set(['--package-path']),
                                            }
                                          : undefined;
    if (inlineCodeSpec) {
      const interpState = cloneChildProcessState(state);
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, interpState);
      }
      const interpPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      let sawInlineCode = false;
      let sawModuleFlag = false;
      let firstPositionalIdx = -1;
      const phpFileWords: ShellWord[] = [];

      for (let ci = 0; ci < rest.length; ci += 1) {
        const w = rest[ci]!;
        if (w.value === '--') {
          firstPositionalIdx = ci + 1;
          break;
        }
        if (!w.value.startsWith('-') || w.value === '-') {
          firstPositionalIdx = ci;
          break;
        }
        if (isBunOrDenoProg && w.value === '--cwd') {
          const dirWord = rest[ci + 1];
          if (dirWord) {
            applyDirectoryChange(interpState, dirWord);
            ci += 1;
          } else {
            interpState.cwdOpaque = true;
          }
          continue;
        }
        if (isBunOrDenoProg && w.value.startsWith('--cwd=')) {
          const rawEq = w.raw.indexOf('=');
          applyDirectoryChange(
            interpState,
            {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice('--cwd='.length),
              value: w.value.slice('--cwd='.length),
              built: w.built,
              substitutions: w.substitutions,
            },
            true,
          );
          continue;
        }
        if (isPwshProg && /^--?(?:c|command|e|ec|enc|encodedcommand)(?:=|:|$)/i.test(w.value)) {
          sawInlineCode = true;
          const sepIdx = w.value.search(/[=:]/);
          if (sepIdx > 0) {
            const code = w.value.slice(sepIdx + 1);
            if (w.built) noteUnread(`${prog} ${w.value.slice(0, sepIdx)} executes dynamic code`);
            if (code.trim()) visitor?.onCode?.({ language: 'powershell', code });
          } else if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(`${prog} ${w.value} executes dynamic code`);
            if (codeWord.value.trim()) visitor?.onCode?.({ language: 'powershell', code: codeWord.value });
            ci += 1;
          }
          continue;
        }
        if (isPwshProg && /^--?(?:f|file)(?:=|:|$)/i.test(w.value)) {
          const sepIdx = w.value.search(/[=:]/);
          if (sepIdx > 0) {
            const rawSep = w.raw.search(/[=:]/);
            const fileVal = w.value.slice(sepIdx + 1);
            inspectScriptFile(
              {
                raw: rawSep >= 0 ? w.raw.slice(rawSep + 1) : fileVal,
                value: fileVal,
                built: w.built,
                substitutions: w.substitutions,
              },
              interpState,
              depth,
              false,
              interpPiped,
              false,
              'powershell',
            );
          } else if (ci + 1 < rest.length) {
            inspectScriptFile(rest[ci + 1]!, interpState, depth, false, interpPiped, false, 'powershell');
            ci += 1;
          }
          continue;
        }
        if (isErlProg && (w.value === '-eval' || w.value === '-s' || w.value === '-run')) {
          sawInlineCode = true;
          if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(`erl ${w.value} executes dynamic code`);
            if (codeWord.value.trim()) visitor?.onCode?.({ language: 'erlang', code: codeWord.value });
            ci += 1;
          }
          continue;
        }
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
          if (inlineCodeSpec.longFlags.has(flagName)) {
            sawInlineCode = true;
            if (eq > 0) {
              const code = w.value.slice(eq + 1);
              if (w.built) noteUnread(`${prog} ${flagName} executes dynamic code`);
              if (code.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code });
            } else if (ci + 1 < rest.length) {
              const codeWord = rest[ci + 1]!;
              if (codeWord.built) noteUnread(`${prog} ${flagName} executes dynamic code`);
              if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
              ci += 1;
            }
          } else if (isPhpProg && flagName === '--file') {
            if (eq > 0) {
              const rawEq = w.raw.indexOf('=');
              phpFileWords.push({
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
                value: w.value.slice(eq + 1),
                built: w.built,
                substitutions: w.substitutions,
              });
            } else if (ci + 1 < rest.length) {
              phpFileWords.push(rest[ci + 1]!);
              ci += 1;
            }
          } else if (eq < 0 && inlineCodeSpec.otherValueLongs.has(flagName)) {
            if (ci + 1 < rest.length) ci += 1;
          }
          continue;
        }
        if (w.value.startsWith('-') && w.value.length > 1) {
          for (let k = 1; k < w.value.length; k += 1) {
            const ch = w.value[k]!;
            if (inlineCodeSpec.shortChars.has(ch)) {
              sawInlineCode = true;
              const attached = w.value.slice(k + 1);
              if (attached.length > 0) {
                if (w.built) noteUnread(`${prog} -${ch} executes dynamic code`);
                if (attached.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: attached });
              } else if (ci + 1 < rest.length) {
                const codeWord = rest[ci + 1]!;
                if (codeWord.built) noteUnread(`${prog} -${ch} executes dynamic code`);
                if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
                ci += 1;
              }
              break;
            }
            if (isPythonProg && ch === 'm') {
              sawModuleFlag = true;
              if (k + 1 === w.value.length && ci + 1 < rest.length) ci += 1;
              break;
            }
            if (isRubyProg && ch === 'C') {
              const attached = w.value.slice(k + 1);
              if (attached.length > 0) {
                applyDirectoryChange(interpState, { raw: attached, value: attached, built: w.built, substitutions: w.substitutions }, true);
              } else if (ci + 1 < rest.length) {
                applyDirectoryChange(interpState, rest[ci + 1]!);
                ci += 1;
              }
              break;
            }
            if (isPhpProg && ch === 'f') {
              const attached = w.value.slice(k + 1);
              if (attached.length > 0) {
                phpFileWords.push({ raw: attached, value: attached, built: w.built, substitutions: w.substitutions });
              } else if (ci + 1 < rest.length) {
                phpFileWords.push(rest[ci + 1]!);
                ci += 1;
              }
              break;
            }
            if (isPerlProg && (ch === '0' || ch === 'l')) {
              if (
                ch === '0'
                && k + 2 < w.value.length
                && (w.value[k + 1] === 'x' || w.value[k + 1] === 'X')
                && /[0-9a-fA-F]/.test(w.value[k + 2]!)
              ) {
                k += 2;
                while (k + 1 < w.value.length && /[0-9a-fA-F]/.test(w.value[k + 1]!)) {
                  k += 1;
                }
              } else {
                while (k + 1 < w.value.length && /[0-7]/.test(w.value[k + 1]!)) {
                  k += 1;
                }
              }
              continue;
            }
            if (inlineCodeSpec.attachedOptionalShorts?.has(ch)) {
              const attached = w.value.slice(k + 1);
              if (ch === 'x' && (isPerlProg || isRubyProg) && attached.length > 0) {
                applyDirectoryChange(
                  interpState,
                  { raw: attached, value: attached, built: w.built, substitutions: w.substitutions },
                  true,
                );
              }
              break;
            }
            if (inlineCodeSpec.otherValueShorts.has(ch)) {
              if (k + 1 === w.value.length && ci + 1 < rest.length) {
                ci += 1;
              }
              break;
            }
          }
        }
      }

      for (const phpFile of phpFileWords) {
        inspectScriptFile(phpFile, interpState, depth, false, interpPiped, false, 'php');
      }

      const isPipedOrInheritedStdin = optionsWalk?.pipedStdin === true || state.stdinRedirected;
      const inputRedirects = redirects.filter((r) => {
        const op = r.operator.replace(/^\d+/, '');
        return op === '<' || op === '<>' || op === '<&' || op.startsWith('<<');
      });
      const isBenignQuery =
        rest.length > 0
        && rest.every(
          (w) =>
            !w.built
            && (
              w.value === '-V'
              || w.value === '--version'
              || w.value === '-h'
              || w.value === '--help'
              || (!isPythonProg && w.value === '-v')
            ),
        );
      const inspectStdinCode = (label: string): void => {
        if (isPipedOrInheritedStdin) {
          noteUnread(`${label} reads code from standard input`);
          return;
        }
        if (inputRedirects.length > 0) {
          for (const redir of inputRedirects) {
            const op = redir.operator.replace(/^\d+/, '');
            if (op === '<' || op === '<>') {
              if (!readScripts) {
                noteUnread(`${label} reads code from redirected file "${redir.target.value}"`);
              } else {
                inspectScriptFile(redir.target, interpState, depth, false, false, false, inlineCodeSpec.lang);
              }
            } else if (op === '<<<') {
              if (redir.target.value.trim()) {
                visitor?.onCode?.({ language: inlineCodeSpec.lang, code: redir.target.value });
              }
              noteUnread(`${label} reads code from here-string (${redir.operator})`);
            } else {
              noteUnread(`${label} reads code from here-document/fd redirect (${redir.operator})`);
            }
          }
          return;
        }
        noteUnread(`${label} reads code from standard input`);
      };

      if (firstPositionalIdx >= 0 && firstPositionalIdx < rest.length) {
        const firstPos = rest[firstPositionalIdx]!;
        if (prog === 'deno') {
          if (firstPos.value === 'eval') {
            for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
              const dw = rest[di]!;
              if (dw.value === '--') {
                if (di + 1 < rest.length) {
                  const codeWord = rest[di + 1]!;
                  if (codeWord.built) noteUnread('deno eval executes dynamic code');
                  if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
                }
                break;
              }
              if (dw.value.startsWith('-')) {
                if (!dw.value.includes('=') && inlineCodeSpec.otherValueLongs.has(dw.value) && di + 1 < rest.length) {
                  di += 1;
                }
                continue;
              }
              if (dw.built) noteUnread('deno eval executes dynamic code');
              if (dw.value.trim()) visitor?.onCode?.({ language: 'javascript', code: dw.value });
              break;
            }
          } else if (firstPos.value === 'run') {
            let runTarget: ShellWord | undefined;
            for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
              const dw = rest[di]!;
              if (dw.value === '--') {
                runTarget = rest[di + 1];
                break;
              }
              if (dw.value === '--cwd' && di + 1 < rest.length) {
                applyDirectoryChange(interpState, rest[di + 1]!);
                di += 1;
                continue;
              }
              if (dw.value.startsWith('--cwd=')) {
                const rawEq = dw.raw.indexOf('=');
                applyDirectoryChange(
                  interpState,
                  {
                    raw: rawEq >= 0 ? dw.raw.slice(rawEq + 1) : dw.value.slice('--cwd='.length),
                    value: dw.value.slice('--cwd='.length),
                    built: dw.built,
                    substitutions: dw.substitutions,
                  },
                  true,
                );
                continue;
              }
              if (dw.value.startsWith('-') && dw.value !== '-') {
                if (!dw.value.includes('=') && inlineCodeSpec.otherValueLongs.has(dw.value) && di + 1 < rest.length) {
                  di += 1;
                }
                continue;
              }
              runTarget = dw;
              break;
            }
            if (runTarget && runTarget.value === '-') {
              if (!sawInlineCode) inspectStdinCode('deno run');
            } else if (runTarget && !runTarget.value.includes(':')) {
              inspectScriptFile(runTarget, interpState, depth, false, interpPiped, false, 'javascript');
            }
          } else if (!sawInlineCode && firstPos.value === '-') {
            inspectStdinCode(prog);
          } else if (
            !sawInlineCode
            && firstPos.value !== '-'
            && firstPos.value !== 'repl'
            && !firstPos.value.includes(':')
            && (firstPos.built || firstPos.value.includes('/') || /\.[cm]?[jt]sx?$/.test(firstPos.value))
          ) {
            inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'javascript');
          }
        } else if (prog === 'bun') {
          if (!sawInlineCode && firstPos.value === '-') {
            inspectStdinCode(prog);
          } else if (
            !sawInlineCode
            && firstPos.value !== '-'
            && firstPos.value !== 'repl'
            && (firstPos.built || firstPos.value.includes('/') || /\.[cm]?[jt]sx?$/.test(firstPos.value))
          ) {
            inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'javascript');
          }
        } else if (prog === 'swift') {
          if (!sawInlineCode && firstPos.value === '-') {
            inspectStdinCode(prog);
          } else if (
            !sawInlineCode
            && firstPos.value !== '-'
            && firstPos.value !== 'repl'
            && (firstPos.built || firstPos.value.includes('/') || firstPos.value.endsWith('.swift'))
          ) {
            inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'swift');
          }
        } else if (!sawInlineCode && !sawModuleFlag && phpFileWords.length === 0) {
          if (firstPos.value === '-') {
            inspectStdinCode(prog);
          } else {
            inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
          }
        }
      } else if (
        !sawInlineCode
        && !sawModuleFlag
        && phpFileWords.length === 0
        && !isBenignQuery
        && (interpPiped || inputRedirects.length > 0)
      ) {
        inspectStdinCode(prog);
      }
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
    for (const a of node.assignments) {
      allAssignments.push(a.value);
    }
    inspectWordsForSubstitutions(node.assignments, state, depth);
    inspectWordsForSubstitutions(node.words, state, depth);
    for (const r of node.redirects) {
      inspectWordsForSubstitutions([r.target], state, depth);
    }
    if (node.words.length > 0) {
      if (node.assignments.length > 0) {
        for (const a of node.assignments) {
          const eq = findAssignmentEquals(a.value);
          const rawEq = findAssignmentEquals(a.raw);
          const lhs = (eq >= 0 ? a.value.slice(0, eq) : a.value).replace(/\+$/, '');
          const rawLhs = (rawEq >= 0 ? a.raw.slice(0, rawEq) : a.raw).replace(/\+$/, '');
          scanArraySubscripts(lhs, rawLhs, state);
          const varName = stripArraySubscript(lhs);
          if (eq > 0 && varName && state.integers.has(varName)) {
            const val = a.value.slice(eq + 1);
            recordArithmeticAssignments(val, state);
            const rawRhs = rawEq >= 0 ? a.raw.slice(rawEq + 1) : '';
            if (a.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || a.substitutions.length > 0)) {
              markDynamicVarMutation(state);
              noteUnread(`Dynamic arithmetic assignment to integer variable "${varName}"`);
            }
          }
        }
      }
      recordWriteRedirects(node.redirects, state);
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
    } else {
      if (node.assignments.length > 0) {
        // Bare variable assignment (`CDPATH=/foo`, `HOME=/bar`) persists in the current shell.
        applyEnvAssignments(node.assignments, state);
      }
      if (node.redirects.length > 0) {
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
      }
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
      integers: new Set(),
      writtenPaths: new Set(),
      opaqueWrite: false,
    },
    0,
  );

  return {
    programs,
    unreadReasons,
    tooDeep,
    scriptTooLarge,
    reconstructedCommands: [...new Set(reconstructedCommands)],
    assignments: [...new Set(allAssignments)],
    binaryExecutables,
  };
}
