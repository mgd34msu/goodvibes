/**
 * product-commands.ts, a model's command that reaches past the gate through GoodVibes itself: one that runs one of the
 * product's own programs to change something (`goodvibes do`, `goodvibes-agent find`, `goodvibes-daemon` with any
 * subcommand but help and version), or that reads or writes the files under the GoodVibes home (the operator token, the
 * settings, the secret stores, the permission rules). Either can loosen a protection without the owner's yes: the
 * program speaks to the daemon with the owner's own credential, and the files hold that credential and the rules. The
 * gate classes such a command as one that loosens a protection (gate/classify.ts `recognizeOwnerOnly`): put to the
 * owner, opening on No, in every mode, YOLO included (it is the door to the owner's own acts), each time.
 *
 * Decided by what a command RESOLVES to, not by its words:
 * - every path-like word is read as the shell would expand it (`~`, `~user`, `$HOME`, `${HOME}`, quotes joined, a
 *   relative path after an earlier `cd`) and then where it really is (a link, `/proc/self/root`), through the probe the
 *   caller hands in; a glob whose fixed part holds a GoodVibes home counts;
 * - the program in command position is resolved the same way (a link named `gv` to `goodvibes` is `goodvibes`);
 * - a command it cannot resolve because of indirection reaching it counts, when in doubt: a variable or substitution in
 *   command position, `eval`, a shell handed a script on standard input, `at`/`batch`/`crontab`/`systemd-run`, unsetting
 *   the model's mark (`env -u`, `unset`), inline interpreter code (`python -c`, `node -e`), a script file it cannot
 *   read; and what `xargs`, `find -exec`, `sh -c`, `script -c`, a launcher (`nohup`, `setsid`, `timeout`, ...), a shell
 *   script file or `source` runs is read in turn, a few levels deep (deeper counts);
 * - an interpreter given a script file it cannot read counts, as an unreadable shell script does;
 * - with no working sandbox (`probe.sandboxed` not true) also what runs code this cannot resolve: an interpreter's script
 *   that reaches the home or runs a program by a name it builds at run time, inline `awk` code that runs or reads
 *   something itself, `make -f`, `go run`, `cargo run`, and a program named by a path that is a compiled file outside
 *   the system's own folders or not there yet (one the same command builds);
 * - a terminal the model can type into (`tmux`, `screen`, ...), `ssh` to this machine, `docker` with a mount of the home
 *   or a GoodVibes home, `git -c` or `git config` of a key that runs a program (hooks path, aliases, filters, ...), a read
 *   of another process's `/proc/<pid>/environ`, `cmdline` or `mem`, and a recursive read of a folder holding a GoodVibes
 *   home (`grep -r ~`, `find ~`, `tar cf - ~`; `rg`, `ag` only when told to read hidden folders), unless it leaves the
 *   GoodVibes home out itself (`grep --exclude-dir=.goodvibes`).
 *
 * Pure: the GoodVibes homes, the person's home and the file-system probe are handed in by the caller (the permission
 * manager), never read from the environment here.
 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  COMPOUND_CONTINUATION_KEYWORDS,
  findAnsiCQuoteClose,
  findArithmeticParenClose,
  findBacktickClose,
  findBalancedParenClose,
  findExtglobClose,
  findParamExpansionClose,
  lineContinuationLength,
  matchRedirectAt,
  scanShellSubscript,
  skipAnsiCQuote,
  skipBacktick,
  skipBalancedParen,
  skipLineContinuations,
  skipParamExpansion,
} from '../runtime/permissions/normalization/tokenizer.js';
import { isEnvAssignmentToken, matchEnvAssignmentPrefix } from '../runtime/permissions/normalization/canonicalizer.js';
import { splitShellCommand } from '../runtime/permissions/rules/prefix.js';
import type { ShellCommandAt } from '../runtime/permissions/exec-command-text.js';
import {
  consumesNextValueFlag,
  expandParallelInputGroups,
  expandsAtRun,
  findUnquotedCaseCloseParen,
  hasShortBoolFlag,
  isCompiledBinaryHead,
  isFindSingleValuePredicate,
  matchParallelOption,
  matchShortValueFlag,
  parseXargsShortFlag,
  scanShellSubstitutions,
  shellWord,
  splitEnvSplitString,
} from './command-walk.js';
import { pathRunsByItself } from './run-by-itself.js';

/** What the caller lets the classifier read of the file system, and the person's home. Each part optional. */
export interface ProductReachProbe {
  /** Where a path really is (links followed, `/proc/self/root` included); the path itself when it cannot be read. */
  readonly realPath?: ((path: string) => string) | undefined;
  /** A script file's text, bounded; undefined when it cannot be read or is not a file. */
  readonly readText?: ((path: string) => string | undefined) | undefined;
  /** The person's login home: what `~` and `$HOME` expand to. */
  readonly home?: string | undefined;
  /** This machine's own names (its host name), as `ssh` would be given them. */
  readonly hostNames?: readonly string[] | undefined;
  /**
   * The model's commands run inside a working sandbox (the exec sandbox switched on and available here). Absent or
   * false: they run on the host, and code this cannot resolve counts.
   */
  readonly sandboxed?: boolean | undefined;
}

/** The product's own programs, by the names they are installed under. */
const PRODUCT_PROGRAMS: ReadonlySet<string> = new Set(['goodvibes', 'goodvibes-agent', 'goodvibes-daemon']);
/** The only words after a product program that change nothing. */
const READ_ONLY_WORDS: ReadonlySet<string> = new Set(['help', '--help', '-h', 'version', '--version', '-v', '-V']);
/** Words that start another program in front of the one that runs (their options skipped). */
const LAUNCHERS: ReadonlySet<string> = new Set(['env', 'exec', 'nohup', 'command', 'time', 'nice', 'ionice', 'sudo', 'doas', 'setsid', 'stdbuf', 'timeout', 'chrt', 'taskset', 'caffeinate', 'unbuffer', 'chronic', 'flock', 'watch', 'parallel', 'builtin']);
/** Programs that run a command later or elsewhere by themselves: what they run is never read here. */
const SCHEDULERS: ReadonlySet<string> = new Set(['at', 'batch', 'crontab', 'systemd-run', 'launchctl', 'schtasks', 'eval', 'expect']);
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'ash', 'busybox']);
const INTERPRETERS: ReadonlySet<string> = new Set(['python', 'python2', 'python3', 'pypy', 'pypy3', 'node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node', 'perl', 'ruby', 'php', 'lua', 'luajit', 'osascript', 'pwsh', 'powershell', 'tclsh', 'wish', 'Rscript', 'julia', 'groovy', 'elixir', 'erl', 'guile', 'racket', 'swift']);
/** Interpreters whose code is the first word after their options (inline), unless `-f` names a file. */
const AWKS: ReadonlySet<string> = new Set(['awk', 'gawk', 'mawk', 'nawk', 'busybox-awk']);
/** Programs that give the model a terminal another of its commands can type into later. */
const TERMINAL_DRIVERS: ReadonlySet<string> = new Set(['tmux', 'screen', 'byobu', 'zellij', 'dtach', 'abduco', 'reptyr', 'ttyd', 'conspy']);
/** Programs that start a shell on a machine they connect to. */
const REMOTE_SHELLS: ReadonlySet<string> = new Set(['ssh', 'mosh', 'autossh', 'slogin']);
/** ssh's single-letter options that take a value. */
const SSH_VALUE_FLAGS: ReadonlySet<string> = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w']);
/** ssh `-o` directives that run a command on this machine itself, load conditional config, or load native modules. */
const SSH_EXEC_OPTION = /(?:ProxyCommand|LocalCommand|PermitLocalCommand|KnownHostsCommand|Match|Include|PKCS11Provider|SecurityKeyProvider)/i;
/** Interpreter flags that only query version or help without running code from stdin. */
const BENIGN_INTERPRETER_QUERY_FLAGS: ReadonlySet<string> = new Set(['-v', '-V', '--version', '-h', '--help']);
/** grep short options that take a value token. */
const GREP_VALUE_SHORT_FLAGS: ReadonlySet<string> = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']);
/** grep long options that take a value token. */
const GREP_VALUE_LONG_OPTIONS: ReadonlySet<string> = new Set(['--regexp', '--file', '--max-count', '--label', '--exclude', '--exclude-from', '--include']);
/** Container programs whose mounts expose a folder of this machine. */
const CONTAINERS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'finch']);
/** Git configuration keys whose value is a program git runs, or a file it loads more configuration from. */
const GIT_RUNNING_KEYS = /^(?:core\.(?:hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)|alias\..+|filter\..+|diff\..+\.(?:textconv|command)|diff\.external|difftool\..+|merge\..+\.driver|mergetool\..+|init\.templatedir|credential(?:\..+)?\.helper|include\.path|includeif\..+|sequence\.editor|gpg\.(?:.+\.)?program|gpg\.ssh\.defaultkeycommand|hook\..+|uploadpack\.packobjectshook|receive\.procreceiverefs|protocol\..+\.allow|remote\..+\.(?:uploadpack|receivepack|proxy|vcs)|gc\.recentobjectshook|pager\..+|interactive\.difffilter|instaweb\..+|web\.browser|browser\..+\.(?:cmd|path)|guitool\..+\.cmd|man\..+\.cmd|sendemail\..+)$/;
/** Git configuration section prefixes whose keys can execute programs, load configuration, or weaken trust. */
const GIT_RUNNING_SECTIONS: ReadonlySet<string> = new Set([
  'core', 'alias', 'filter', 'diff', 'difftool', 'merge', 'mergetool', 'init', 'credential', 'fsmonitor', 'gpg',
  'hook', 'ssh', 'http', 'url', 'include', 'includeif', 'safe', 'uploadpack', 'receive',
  'sequence', 'protocol', 'remote', 'gc', 'pager', 'interactive', 'instaweb', 'web',
  'browser', 'guitool', 'man', 'sendemail',
]);
/** Programs that read a folder's files all the way down. */
const RECURSIVE_READERS: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find', 'tar', 'bsdtar', 'zip', '7z', 'cp', 'rsync', 'scp', 'strings']);
/** Recursive readers that leave hidden folders out unless told otherwise. */
const SKIP_HIDDEN = new Map<string, RegExp>([
  ['rg', /^(?:-[a-zA-Z.]*[u.]|--hidden|--unrestricted|--no-ignore-dot)$/],
  ['ag', /^(?:-[a-zA-Z]*u|--hidden|--unrestricted|--all-types)$/],
]);
/** Where the system's own compiled programs live: a compiled file elsewhere is one somebody made here. */
const SYSTEM_PROGRAM_FOLDERS: readonly string[] = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/opt/', '/nix/', '/snap/', '/gnu/', '/System/', '/Applications/', '/Library/'];
/**
 * The product's own marks and the variables its programs read to know who and where they are: the model's command mark
 * (`GOODVIBES_COMMAND_FROM_MODEL`), the homes (`GOODVIBES_HOME`, `GOODVIBES_DAEMON_HOME`, `GOODVIBES_AGENT_HOME`, the
 * `GOODVIBES_*_SURFACE_ROOT` folders, `GOODVIBES_DAEMON_SETTINGS_ROOT`), the credentials (`GOODVIBES_DAEMON_TOKEN`,
 * `GOODVIBES_OPERATOR_TOKEN`, `GOODVIBES_OPERATOR_TOKEN_STORE`, `GOODVIBES_CONNECTED_HOST_TOKEN`, `GOODVIBES_HTTP_TOKEN`,
 * `GOODVIBES_WORKER_TOKEN`), the daemon it talks to (`GOODVIBES_DAEMON_URL`, `GOODVIBES_BASE_URL`) and every other
 * `GOODVIBES_` variable: a command or script that sets, clears or overrides one (an assignment, `export`, `unset`,
 * `env -u`, code naming it) is reaching for what the product decides by, and is asked in every mode. Matched by the
 * prefix, so a variable added later is one too. No daemon decision depends on any of them: a `do` is a command line by
 * the registration it runs under (daemon/program-registrations.ts), whatever its environment says.
 */
const PRODUCT_MARK = /\bGOODVIBES_[A-Z0-9_]+\b/;
/** How a command may name the GoodVibes home without spelling its directory. */
const HOME_VARIABLES = /\$\{?GOODVIBES_(?:DAEMON_)?HOME\}?/;
/** Deeper than this, a command that runs another is taken as reaching (fails closed). */
const MAX_DEPTH = 4;

interface Reach {
  readonly homes: readonly string[];
  readonly probe: ProductReachProbe;
}

/** Bash compound-command openers allowed after `coproc [NAME]`. */
const COPROC_COMPOUND_OPENERS: ReadonlySet<string> = new Set([
  '{', '(', 'if', 'for', 'select', 'while', 'until', 'case', '[[', '((',
]);

/** Whether a segment word opens a Bash compound command after `coproc NAME`. */
function isCoprocCompoundToken(word: string, rawWord: string | undefined): boolean {
  if (rawWord !== undefined) {
    if (COPROC_COMPOUND_OPENERS.has(rawWord)) return true;
    return rawWord.startsWith('(') || rawWord.startsWith('{');
  }
  return COPROC_COMPOUND_OPENERS.has(word) || word.startsWith('(') || word.startsWith('{');
}

interface ParsedSegmentWords {
  readonly argvRawWords: string[];
  readonly argvWords: string[];
  readonly redirectTargets: string[];
  readonly rawRedirectTargets: string[];
  readonly unclosed: boolean;
}

/**
 * Splits a single shell segment into non-redirection argv words and unquoted
 * redirection target words using the tokenizer's redirection matcher
 * (`matchRedirectAt`), while honouring quotes, ANSI-C `$'...'`, locale `$"..."`,
 * backslash escapes, `${...}`, `$(...)`, `$((...))`, `<(...)`, `>(...)`, and
 * backticks. Sets `unclosed: true` whenever a quote or expansion is unclosed or
 * Bash-vs-POSIX ambiguous so callers fail closed.
 */
function parseSegmentWords(segment: string, inCase = false): ParsedSegmentWords {
  const argvRawWords: string[] = [];
  const argvWords: string[] = [];
  const redirectTargets: string[] = [];
  const rawRedirectTargets: string[] = [];
  let unclosed = false;
  let i = 0;
  const len = segment.length;

  const skipBlanks = (): void => {
    while (i < len) {
      const cont = lineContinuationLength(segment, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      if (segment[i] === ' ' || segment[i] === '\t' || segment[i] === '\n' || segment[i] === '\r') {
        i++;
        continue;
      }
      break;
    }
  };

  const readWord = (): string => {
    const start = i;
    let quote: '' | '"' | '\'' = '';
    let built = '';
    let hadLineContinuation = false;
    let chunkStart = i;
    const flushChunk = (upTo: number): void => {
      if (upTo > chunkStart) built += segment.slice(chunkStart, upTo);
    };
    while (i < len) {
      const ch = segment[i]!;
      if (quote === '\'') {
        if (ch === '\'') quote = '';
        i++;
        continue;
      }
      if (quote === '"') {
        const cont = lineContinuationLength(segment, i);
        if (cont > 0) {
          flushChunk(i);
          hadLineContinuation = true;
          i += cont;
          chunkStart = i;
          continue;
        }
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '$') {
          const afterDollar = skipLineContinuations(segment, i + 1);
          if (segment[afterDollar] === '{') {
            if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            const close = findParamExpansionClose(segment, i, true);
            if (close < 0) {
              unclosed = true;
              i = len;
              break;
            }
            i = close + 1;
            continue;
          }
          if (segment[afterDollar] === '(') {
            if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            const close = findBalancedParenClose(segment, i);
            if (close < 0) {
              unclosed = true;
              i = len;
              break;
            }
            i = close + 1;
            continue;
          }
        }
        if (ch === '`') {
          const close = findBacktickClose(segment, i);
          if (close < 0) {
            unclosed = true;
            i = len;
            break;
          }
          i = close + 1;
          continue;
        }
        if (ch === '"') quote = '';
        i++;
        continue;
      }
      const cont = lineContinuationLength(segment, i);
      if (cont > 0) {
        flushChunk(i);
        hadLineContinuation = true;
        i += cont;
        chunkStart = i;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '\\') {
        i += i + 1 < len ? 2 : 1;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(segment, i + 1);
        if (segment[afterDollar] === '{') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          const close = findParamExpansionClose(segment, i, false);
          if (close < 0) {
            unclosed = true;
            i = len;
            break;
          }
          i = close + 1;
          continue;
        }
        if (segment[afterDollar] === '\'') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          const close = findAnsiCQuoteClose(segment, i);
          if (close < 0) {
            unclosed = true;
            i = len;
            break;
          }
          i = close + 1;
          continue;
        }
        if (segment[afterDollar] === '"') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          quote = '"';
          i = afterDollar + 1;
          continue;
        }
        if (segment[afterDollar] === '(') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          const close = findBalancedParenClose(segment, i);
          if (close < 0) {
            unclosed = true;
            i = len;
            break;
          }
          i = close + 1;
          continue;
        }
      }
      if (ch === '<' || ch === '>') {
        const afterRedir = skipLineContinuations(segment, i + 1);
        if (segment[afterRedir] === '(') {
          if (afterRedir > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterRedir; }
          const close = findBalancedParenClose(segment, i);
          if (close < 0) {
            unclosed = true;
            i = len;
            break;
          }
          i = close + 1;
          continue;
        }
        break;
      }
      if (ch === '`') {
        const close = findBacktickClose(segment, i);
        if (close < 0) {
          unclosed = true;
          i = len;
          break;
        }
        i = close + 1;
        continue;
      }
      if (ch === '"' || ch === '\'') {
        quote = ch;
        i++;
        continue;
      }
      // Stop before an unquoted redirection operator glued onto the end of a word
      // (e.g. `foo>/dev/null`, `>/dev/null</dev/null`, `0</dev/null>/dev/null`, `foo&>/dev/null`).
      if (ch === '&' && segment[skipLineContinuations(segment, i + 1)] === '>') break;
      // Unquoted `(` and `)` are POSIX shell delimiters (e.g. `if(cmd)`, `!(cmd)`, `then(cmd)`,
      // `(cmd)2>/dev/null`, `f(){`, `x)cmd`), except Bash array assignments `a=(...)` and
      // extglob patterns `[@+*?!](...)`.
      if (ch === '(') {
        if (i > start) {
          const currentPrefix = hadLineContinuation ? built + segment.slice(chunkStart, i) : segment.slice(start, i);
          const prev = currentPrefix[currentPrefix.length - 1];
          if (prev === '=' && isEnvAssignmentToken(currentPrefix)) {
            const close = findBalancedParenClose(segment, i - 1);
            if (close >= 0) {
              i = close + 1;
              continue;
            }
          }
          const isExtglob = (prev === '@' || prev === '+' || prev === '*' || prev === '?' || prev === '!')
            && (inCase || argvRawWords.length > 0 || prev !== '!');
          if (isExtglob) {
            const close = findExtglobClose(segment, i);
            if (close >= 0) {
              i = close + 1;
              continue;
            }
          }
          break;
        }
        i++;
        break;
      }
      if (ch === ')') {
        if (i > start) break;
        i++;
        break;
      }
      i++;
    }
    if (quote !== '') unclosed = true;
    return hadLineContinuation ? (flushChunk(i), built) : segment.slice(start, i);
  };

  while (i < len) {
    skipBlanks();
    if (i >= len) break;
    const ch = segment[i]!;
    if (ch === '#') {
      while (i < len && segment[i] !== '\n' && segment[i] !== '\r') i++;
      continue;
    }
    if (
      ch === '('
      && segment[skipLineContinuations(segment, i + 1)] === '('
      && (
        argvRawWords.length === 0
        || ['for', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{'].includes(argvRawWords[argvRawWords.length - 1]!)
      )
    ) {
      const arithClose = findArithmeticParenClose(segment, i);
      if (arithClose >= 0) {
        const arithRaw = segment.slice(i, arithClose + 1);
        argvRawWords.push(arithRaw);
        argvWords.push(arithRaw);
        i = arithClose + 1;
        continue;
      }
    }
    if (ch === '<' || ch === '>' || ch === '&' || ch === '{' || (ch >= '0' && ch <= '9')) {
      const redir = matchRedirectAt(segment, i);
      if (redir !== undefined) {
        i = redir.end;
        skipBlanks();
        if (i < len) {
          const targetRaw = readWord();
          if (targetRaw.length > 0 && !redir.isHeredoc) {
            redirectTargets.push(shellWord(targetRaw));
            rawRedirectTargets.push(targetRaw);
          }
        }
        continue;
      }
    }
    const raw = readWord();
    if (raw.length > 0) {
      argvRawWords.push(raw);
      argvWords.push(shellWord(raw));
    } else {
      i++;
    }
  }

  return { argvRawWords, argvWords, redirectTargets, rawRedirectTargets, unclosed };
}

/** The raw shell words of one segment before quote removal: splits on unquoted blanks, keeping quoted runs, ANSI-C quotes, escapes and substitutions together. */
function rawWordsOf(segment: string): string[] {
  const words: string[] = [];
  let i = 0;
  const len = segment.length;
  while (i < len) {
    while (i < len) {
      const cont = lineContinuationLength(segment, i);
      if (cont > 0) { i += cont; continue; }
      if (segment[i] === ' ' || segment[i] === '\t' || segment[i] === '\n' || segment[i] === '\r') { i++; continue; }
      break;
    }
    if (i >= len) break;
    const start = i;
    let quote: '' | '"' | '\'' = '';
    let built = '';
    let hadLineContinuation = false;
    let chunkStart = i;
    const flushChunk = (upTo: number): void => {
      if (upTo > chunkStart) built += segment.slice(chunkStart, upTo);
    };
    while (i < len) {
      const ch = segment[i]!;
      if (quote === '\'') {
        if (ch === '\'') quote = '';
        i++;
        continue;
      }
      if (quote === '"') {
        const cont = lineContinuationLength(segment, i);
        if (cont > 0) {
          flushChunk(i);
          hadLineContinuation = true;
          i += cont;
          chunkStart = i;
          continue;
        }
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '$') {
          const afterDollar = skipLineContinuations(segment, i + 1);
          if (segment[afterDollar] === '{') {
            if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            i = skipParamExpansion(segment, i, true);
            continue;
          }
          if (segment[afterDollar] === '(') {
            if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            i = skipBalancedParen(segment, i);
            continue;
          }
        }
        if (ch === '`') {
          i = skipBacktick(segment, i);
          continue;
        }
        if (ch === '"') quote = '';
        i++;
        continue;
      }
      const cont = lineContinuationLength(segment, i);
      if (cont > 0) {
        flushChunk(i);
        hadLineContinuation = true;
        i += cont;
        chunkStart = i;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(segment, i + 1);
        if (segment[afterDollar] === '{') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          i = skipParamExpansion(segment, i);
          continue;
        }
        if (segment[afterDollar] === '\'') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          i = skipAnsiCQuote(segment, i);
          continue;
        }
        if (segment[afterDollar] === '"') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          quote = '"';
          i = afterDollar + 1;
          continue;
        }
        if (segment[afterDollar] === '(') {
          if (afterDollar > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          i = skipBalancedParen(segment, i);
          continue;
        }
      }
      if ((ch === '<' || ch === '>') && segment[skipLineContinuations(segment, i + 1)] === '(') {
        const afterRedir = skipLineContinuations(segment, i + 1);
        if (afterRedir > i + 1) { flushChunk(i + 1); hadLineContinuation = true; chunkStart = afterRedir; }
        i = skipBalancedParen(segment, i);
        continue;
      }
      if (ch === '`') {
        i = skipBacktick(segment, i);
        continue;
      }
      if (ch === '"' || ch === '\'') {
        quote = ch;
        i++;
        continue;
      }
      i++;
    }
    words.push(hadLineContinuation ? (flushChunk(i), built) : segment.slice(start, i));
  }
  return words;
}

/** The words of one shell segment: split on unquoted blanks, quoted runs and escapes kept together, then unquoted. */
function wordsOf(segment: string): string[] {
  return rawWordsOf(segment).map(shellWord);
}

function inside(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Splits a word on `=`, `:`, `,` only outside `{...}` brace expressions so brace globs stay intact. */
function splitWordParts(word: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let braceDepth = 0;
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i]!;
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
    } else if (braceDepth === 0 && (ch === '=' || ch === ':' || ch === ',')) {
      parts.push(word.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(word.slice(start));
  return parts;
}

/** Pattern for `$HOME` and `${HOME...}` expansions (including array subscripts `${HOME[0]}`/`${HOME[@]}`/`${HOME[*]}`). */
const HOME_EXPANSION = /\$\{HOME(?:\[[^\]]*\])?(?:[:#%\/+?=\^,@-][^}]*)?\}|\$HOME\b/g;

/** Pattern for shell glob/brace characters that cannot safely be collapsed through `path.resolve`. */
const PATH_GLOB_CHAR = /[*?[]|(?<!\$)\{/;

const MAX_BRACE_VARIANTS = 64;
const MAX_BRACE_DEPTH = 8;

/**
 * Expands Bash comma brace alternations (`{a,b}`) outside `${...}` up to bounded
 * cardinality and nesting depth. Returns `undefined` when brace nesting or expansion
 * cardinality exceeds the safe cap (callers fail closed).
 */
function expandBraceAlternations(word: string, depth = 0): string[] | undefined {
  if (!word.includes('{')) return [word];
  if (depth > MAX_BRACE_DEPTH) return undefined;
  const len = word.length;
  let searchFrom = 0;
  while (searchFrom < len) {
    let openAt = -1;
    for (let i = searchFrom; i < len; i += 1) {
      const ch = word[i]!;
      if (ch === '$' && word[i + 1] === '{') {
        const close = findParamExpansionClose(word, i, false);
        if (close < 0) return undefined;
        i = close;
        continue;
      }
      if (ch === '{') {
        openAt = i;
        break;
      }
    }
    if (openAt < 0) return [word];
    let braceDepth = 1;
    let maxSeenDepth = 1;
    let closeAt = -1;
    const parts: string[] = [];
    let partStart = openAt + 1;
    for (let i = openAt + 1; i < len; i += 1) {
      const ch = word[i]!;
      if (ch === '$' && word[i + 1] === '{') {
        const close = findParamExpansionClose(word, i, false);
        if (close < 0) return undefined;
        i = close;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        if (braceDepth > maxSeenDepth) maxSeenDepth = braceDepth;
        if (depth + maxSeenDepth > MAX_BRACE_DEPTH) return undefined;
      } else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth === 0) {
          parts.push(word.slice(partStart, i));
          closeAt = i;
          break;
        }
      } else if (ch === ',' && braceDepth === 1) {
        parts.push(word.slice(partStart, i));
        partStart = i + 1;
      }
    }
    if (closeAt < 0) return [word];
    if (parts.length < 2) {
      searchFrom = closeAt + 1;
      continue;
    }
    const prefix = word.slice(0, openAt);
    const suffix = word.slice(closeAt + 1);
    const out: string[] = [];
    for (const alt of parts) {
      const expanded = expandBraceAlternations(`${prefix}${alt}${suffix}`, depth + 1);
      if (expanded === undefined) return undefined;
      if (out.length + expanded.length > MAX_BRACE_VARIANTS) return undefined;
      out.push(...expanded);
    }
    return out;
  }
  return [word];
}

/** A word as a path, the way the shell expands it: `~`, `~user`, `$HOME`, `${HOME}`, `${HOME[0]}`, `${HOME...}`, then against `cwd`. */
function expandedPaths(raw: string, cwd: string | undefined, probe: ProductReachProbe): string[] {
  // A redirection's target is a path too.
  const word = raw.replace(/^\d*[<>]+&?/, '');
  if (word === '') return [];
  const home = probe.home;
  const text = word.replace(HOME_EXPANSION, home ?? '\u0000');
  if (text.includes('\u0000')) return [];
  const candidates: string[] = [];
  const tilde = /^~([A-Za-z0-9._-]*)(\/.*)?$/.exec(text);
  if (tilde) {
    const user = tilde[1]!;
    const rest = tilde[2] ?? '';
    if (user === '') { if (home) candidates.push(`${home}${rest}`); }
    else {
      // Someone's home: where home folders are kept here, and the usual places.
      for (const base of [home ? dirname(home) : undefined, '/home', '/Users', '/var/home'].filter((entry): entry is string => !!entry)) {
        candidates.push(join(base, user) + rest);
      }
      if (user === 'root') candidates.push(`/root${rest}`);
    }
    return candidates;
  }
  if (isAbsolute(text)) return [text];
  if (cwd === undefined) return [];
  // Keep glob characters intact before `pathReaches` inspects them so `resolve(cwd, '**/../../...')`
  // cannot lexically cancel `**` or `*` against a following `..`.
  if (PATH_GLOB_CHAR.test(text)) {
    const base = cwd.endsWith(sep) ? cwd : `${cwd}${sep}`;
    return [`${base}${text}`];
  }
  return [resolve(cwd, text)];
}

/** Whether a path, as given and as it really is, is a GoodVibes home or inside one, or a glob/brace expansion over one. */
function pathReaches(path: string, reach: Reach): boolean {
  const glob = PATH_GLOB_CHAR.exec(path);
  if (glob) {
    // The fixed directory before the glob: a home inside it (or reached via trailing `..`
    // segments after a glob like `**/../../.goodvibes`) can be matched.
    const fixed = path.slice(0, glob.index);
    const lastSep = fixed.lastIndexOf(sep);
    let base = lastSep >= 0 ? resolve(fixed.slice(0, lastSep + 1)) : (fixed || sep);
    const afterGlob = path.slice(glob.index);
    const upCount = (afterGlob.match(/(?:^|\/)\.\.(?=\/|$)/g) ?? []).length;
    for (let step = 0; step < upCount; step += 1) {
      base = dirname(base);
    }
    const realBase = realOf(base || sep, reach);
    if (
      reach.homes.some(
        (home) => inside(home, base || sep) || inside(base || sep, home)
          || inside(home, realBase) || inside(realBase, home),
      )
    ) {
      return true;
    }
    const resolved = resolve(path);
    const realResolved = realOf(resolved, reach);
    return reach.homes.some((home) => inside(resolved, home) || inside(realResolved, home));
  }
  const real = reach.probe.realPath ? reach.probe.realPath(path) : path;
  return reach.homes.some((home) => inside(path, home) || inside(real, home));
}

/** Another process's environment, command line or memory (its own, `self`, is the command's). */
const OTHER_PROCESS = /(?:^|[<>=:,]|\/\/)\/proc\/(?!self\/|thread-self\/)[^/\s]+\/(?:environ|cmdline|mem)\b/;

/** Whether an environment/shell variable name controls command resolution, dynamic loading, or GoodVibes identity. */
function isProtectedEnvName(envName: string): boolean {
  return envName === 'PATH' || RUNS_MORE_CODE.test(envName) || PRODUCT_MARK.test(envName);
}

/** Extracts the variable name from an assignment or bare/subscripted declaration operand. */
function extractDeclaredVarName(token: string): string | undefined {
  const assigned = matchEnvAssignmentPrefix(token);
  if (assigned !== undefined) return assigned.name;
  const bare = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/.exec(token);
  return bare?.[1];
}

/** Whether the LHS (before `=`, or the whole operand when no `=` is present) expands dynamically at runtime. */
function assignmentLhsIsDynamic(word: string, rawWord: string | undefined, eqIndex: number): boolean {
  if (rawWord === undefined) {
    const lhs = eqIndex >= 0 ? word.slice(0, eqIndex) : word;
    return /[$`]/.test(lhs);
  }
  if (eqIndex < 0) return expandsAtRun(rawWord);
  const rawEq = rawWord.indexOf('=');
  const rawLhs = rawEq >= 0 ? rawWord.slice(0, rawEq) : rawWord;
  return expandsAtRun(rawLhs);
}

/**
 * Extracts the replacement substring from a Bash `${param/pat/rep}`, `${param//pat/rep}`,
 * `${param/#pat/rep}`, or `${param/%pat/rep}` body starting at the opening `/` at `slashAt`,
 * respecting escapes, quotes, bracket expressions, and nested `${...}` / `$(...)` / `` `...` ``
 * inside `pat`, and unescaping `\/` to `/` in `rep`. Returns `''` when no second `/` is present.
 */
function extractParamReplacement(body: string, slashAt: number): string {
  let p = slashAt + 1;
  if (body[p] === '/' || body[p] === '#' || body[p] === '%') p += 1;
  let quote: '' | '"' | '\'' = '';
  let inBracket = false;
  let sepAt = -1;
  for (let j = p; j < body.length; j += 1) {
    const c = body[j]!;
    if (quote === '\'') {
      if (c === '\'') quote = '';
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && j + 1 < body.length) { j += 1; continue; }
      if (c === '$' && body[j + 1] === '{') {
        j = skipParamExpansion(body, j, true) - 1;
        continue;
      }
      if (c === '$' && body[j + 1] === '(') {
        j = skipBalancedParen(body, j) - 1;
        continue;
      }
      if (c === '`') {
        j = skipBacktick(body, j) - 1;
        continue;
      }
      if (c === '"') quote = '';
      continue;
    }
    if (inBracket) {
      if (c === '\\' && j + 1 < body.length) { j += 1; continue; }
      if (c === '[' && (body[j + 1] === ':' || body[j + 1] === '.' || body[j + 1] === '=')) {
        const kind = body[j + 1]!;
        const endClass = body.indexOf(`${kind}]`, j + 2);
        if (endClass >= 0) { j = endClass + 1; continue; }
      }
      if (c === ']') inBracket = false;
      continue;
    }
    if (c === '\\' && j + 1 < body.length) { j += 1; continue; }
    if (c === '$' && body[j + 1] === '{') {
      j = skipParamExpansion(body, j, false) - 1;
      continue;
    }
    if (c === '$' && body[j + 1] === '(') {
      j = skipBalancedParen(body, j) - 1;
      continue;
    }
    if (c === '$' && body[j + 1] === '\'') {
      j = skipAnsiCQuote(body, j) - 1;
      continue;
    }
    if (c === '`') {
      j = skipBacktick(body, j) - 1;
      continue;
    }
    if (c === '\'' || c === '"') { quote = c; continue; }
    if (c === '[') {
      inBracket = true;
      if (body[j + 1] === '!' || body[j + 1] === '^') j += 1;
      if (body[j + 1] === ']') j += 1;
      continue;
    }
    if (c === '/') {
      sepAt = j;
      break;
    }
  }
  if (sepAt < 0) return '';
  return body.slice(sepAt + 1).replace(/\\\//g, '/');
}

/** Whether the immediate arithmetic LHS immediately before `opStart` contains dynamic shell expansion (`$` or `` ` ``). */
function arithImmediateLhsHasDynamic(expr: string, opStart: number): boolean {
  let pos = opStart - 1;
  while (pos >= 0 && /\s/.test(expr[pos]!)) pos -= 1;
  if (pos < 0) return false;
  let bracketDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let inBacktick = false;
  let sawDynamic = false;
  for (; pos >= 0; pos -= 1) {
    const ch = expr[pos]!;
    if (inBacktick) {
      if (ch === '`' && expr[pos - 1] !== '\\') inBacktick = false;
      continue;
    }
    if (ch === '`') {
      sawDynamic = true;
      inBacktick = true;
      continue;
    }
    if (ch === ']') { bracketDepth += 1; continue; }
    if (ch === '[') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
      continue;
    }
    if (ch === '}') { braceDepth += 1; continue; }
    if (ch === '{') {
      if (braceDepth === 0) break;
      braceDepth -= 1;
      continue;
    }
    if (ch === ')') { parenDepth += 1; continue; }
    if (ch === '(') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      continue;
    }
    if (ch === '$') {
      sawDynamic = true;
      continue;
    }
    if (bracketDepth > 0 || braceDepth > 0 || parenDepth > 0) continue;
    if (/[A-Za-z0-9_'"\\]/.test(ch)) continue;
    break;
  }
  return sawDynamic;
}

/** Whether the immediate arithmetic operand immediately after a prefix `++`/`--` at `afterOp` contains dynamic expansion (`$` or `` ` ``). */
function arithImmediateRhsHasDynamic(expr: string, afterOp: number): boolean {
  let pos = afterOp;
  while (pos < expr.length && /\s/.test(expr[pos]!)) pos += 1;
  if (pos >= expr.length) return false;
  let bracketDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let inBacktick = false;
  let sawDynamic = false;
  for (; pos < expr.length; pos += 1) {
    const ch = expr[pos]!;
    if (inBacktick) {
      if (ch === '\\' && pos + 1 < expr.length) { pos += 1; continue; }
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === '`') {
      sawDynamic = true;
      inBacktick = true;
      continue;
    }
    if (ch === '$') {
      sawDynamic = true;
      continue;
    }
    if (ch === '[') { bracketDepth += 1; continue; }
    if (ch === ']') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
      continue;
    }
    if (ch === '{') { braceDepth += 1; continue; }
    if (ch === '}') {
      if (braceDepth === 0) break;
      braceDepth -= 1;
      continue;
    }
    if (ch === '(') { parenDepth += 1; continue; }
    if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      continue;
    }
    if (bracketDepth > 0 || braceDepth > 0 || parenDepth > 0) continue;
    if (/[A-Za-z0-9_'"\\]/.test(ch)) continue;
    break;
  }
  return sawDynamic;
}

/** Whether a Bash arithmetic expression writes a protected env/nameref variable (assignment or `++`/`--`), or carries dynamic code when `failOnDynamic` is set. */
function arithExprWritesProtected(
  expr: string,
  namerefs?: ReadonlySet<string>,
  options?: { readonly failOnDynamic?: boolean; readonly checkSub?: (inner: string) => boolean },
): boolean {
  if (options?.failOnDynamic && (expr.includes('$') || expr.includes('`'))) return true;
  if (expr.includes('$(') || expr.includes('`')) {
    const scanned = scanShellSubstitutions(expr, true);
    if (scanned.unclosed) return true;
    if (options?.checkSub !== undefined) {
      for (const inner of scanned.substitutions) {
        if (options.checkSub(inner)) return true;
      }
    } else if (scanned.substitutions.length > 0) {
      return true;
    }
  }
  for (const m of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const targetName = m[1]!;
    if (!isProtectedEnvName(targetName) && namerefs?.has(targetName) !== true) continue;
    let after = m.index! + targetName.length;
    while (after < expr.length && expr[after] === '[') {
      const sub = scanShellSubscript(expr, after);
      if (sub === undefined) return true;
      after = sub.end;
    }
    const tail = expr.slice(after);
    if (/^\s*(?:(?:[+\-*/%&|^]|<<|>>)?=(?!=)|(?:\+\+|--))/.test(tail)) return true;
  }
  for (const m of expr.matchAll(/(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const targetName = m[1]!;
    if (isProtectedEnvName(targetName) || namerefs?.has(targetName) === true) return true;
  }
  if (expr.includes('$') || expr.includes('`')) {
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i]!;
      if ((ch === '+' && expr[i + 1] === '+') || (ch === '-' && expr[i + 1] === '-')) {
        if (arithImmediateLhsHasDynamic(expr, i) || arithImmediateRhsHasDynamic(expr, i + 2)) {
          return true;
        }
        i += 1;
        continue;
      }
      if (ch === '=' && expr[i + 1] !== '=') {
        const prev = i > 0 ? expr[i - 1]! : '';
        const prev2 = i > 1 ? expr[i - 2]! : '';
        if (prev === '=' || prev === '!') continue;
        if ((prev === '<' && prev2 !== '<') || (prev === '>' && prev2 !== '>')) continue;
        const opStart = (prev === '<' && prev2 === '<') || (prev === '>' && prev2 === '>')
          ? i - 2
          : /[+\-*/%&|^]/.test(prev)
            ? i - 1
            : i;
        if (arithImmediateLhsHasDynamic(expr, opStart)) return true;
      }
    }
  }
  return false;
}

/** Whether any `[...]` array subscript inside `token` evaluates an arithmetic expression writing a protected/nameref variable. */
function subscriptWritesProtected(
  token: string,
  namerefs?: ReadonlySet<string>,
  checkSub?: (inner: string) => boolean,
): boolean {
  const opts = checkSub !== undefined ? { checkSub } : undefined;
  let pos = token.indexOf('[');
  while (pos >= 0) {
    const sub = scanShellSubscript(token, pos);
    if (sub === undefined) {
      const rest = token.slice(pos + 1);
      if (arithExprWritesProtected(rest, namerefs, opts) || arithExprWritesProtected(shellWord(rest), namerefs, opts)) {
        return true;
      }
      break;
    }
    const inner = sub.text.slice(1, -1);
    if (
      arithExprWritesProtected(inner, namerefs, opts)
      || arithExprWritesProtected(shellWord(inner), namerefs, opts)
    ) {
      return true;
    }
    pos = token.indexOf('[', sub.end);
  }
  return false;
}

/**
 * Removes unquoted and double-quoted expansions (`$var`, `${...}`, `$(...)`, `` `...` ``)
 * except `$HOME` / `${HOME}` from a raw shell word before quote removal, so empty-expansion
 * splicing such as `~/.good$x""vibes/operator-token` collapses to `~/.good""vibes/operator-token`.
 */
function stripEmptyShellExpansions(raw: string): string {
  let out = '';
  let quote: '' | '\'' | '"' = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '\'') {
      out += ch;
      if (ch === '\'') quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      out += ch + raw[i + 1]!;
      i += 1;
      continue;
    }
    if (quote === '') {
      if (ch === '\'') {
        quote = '\'';
        out += ch;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '\'') {
        const end = skipAnsiCQuote(raw, i);
        out += raw.slice(i, end);
        i = end - 1;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '"') {
        quote = '"';
        out += '$"';
        i += 1;
        continue;
      }
    }
    if (ch === '"') {
      quote = quote === '"' ? '' : '"';
      out += ch;
      continue;
    }
    if (ch === '$') {
      const next = raw[i + 1];
      if (next === '{') {
        const close = findParamExpansionClose(raw, i, quote === '"');
        if (close >= 0) {
          const body = raw.slice(i + 2, close);
          if (/^HOME(?:\[[^\]]*\])?(?:[:#%\/+?=\^,@-][^}]*)?$/.test(body)) out += raw.slice(i, close + 1);
          i = close;
          continue;
        }
      } else if (next === '(' && raw[i + 2] !== '(') {
        const close = findBalancedParenClose(raw, i);
        if (close >= 0) {
          i = close;
          continue;
        }
      } else if (next !== undefined && /[A-Za-z_]/.test(next)) {
        let end = i + 2;
        while (end < raw.length && /[A-Za-z0-9_]/.test(raw[end]!)) end += 1;
        const name = raw.slice(i + 1, end);
        if (name === 'HOME') out += raw.slice(i, end);
        i = end - 1;
        continue;
      } else if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
        i += 1;
        continue;
      }
    }
    if (ch === '`') {
      const close = findBacktickClose(raw, i);
      if (close >= 0) {
        i = close;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function wordReaches(
  word: string,
  cwd: string | undefined,
  reach: Reach,
  expandDepth = 0,
  namerefs?: ReadonlySet<string>,
  checkSub?: (inner: string) => boolean,
): boolean {
  if (HOME_VARIABLES.test(word)) return true;
  if (OTHER_PROCESS.test(word)) return true;
  // Where a path naming a GoodVibes folder lands cannot be verified when `cwd` is unknown or the word expands dynamically.
  if (/\.goodvibe/i.test(word) && (cwd === undefined || /[$`]/.test(word))) return true;
  // Inspect `$((...))` arithmetic expansions for writes to protected/nameref variables.
  if (word.includes('$((')) {
    const arithOpts = checkSub !== undefined ? { checkSub } : undefined;
    for (let i = 0; i < word.length; i += 1) {
      if (word[i] !== '$' || word[i + 1] !== '(' || word[i + 2] !== '(') continue;
      const close = findArithmeticParenClose(word, i + 1);
      if (close < 0) return true;
      const inner = word.slice(i + 3, close - 1);
      if (arithExprWritesProtected(inner, namerefs, arithOpts)) return true;
      i = close;
    }
  }
  // Inspect `${...}` parameter expansions: fail closed on unparseable `${HOME...}` expansions,
  // detect protected-env / nameref writes via `${VAR:=...}`, `${VAR=...}`, array subscripts, or substring arithmetic,
  // and inspect empty/default/alternate/replacement values (`:-`, `-`, `:=`, `=`, `:+`, `+`, `:?`, `?`, `/`, bare `${x}`, etc.).
  if (word.includes('${')) {
    const arithOpts = checkSub !== undefined ? { checkSub } : undefined;
    for (let i = 0; i < word.length; i += 1) {
      if (word[i] !== '$' || word[i + 1] !== '{') continue;
      const close = findParamExpansionClose(word, i, false);
      if (close < 0) return true;
      const body = word.slice(i + 2, close);
      if (/^HOME\b/.test(body)) {
        const cleanHome = /^HOME(?:\[[^\]]*\])?(?:[:#%\/+?=\^,@-][^}]*)?$/.test(body)
          && !body.includes('${') && !body.includes('$(') && !body.includes('`');
        if (!cleanHome && reach.homes.length > 0) return true;
      }
      const testExpansionValue = (val: string): boolean => {
        if (val.length > 0 && wordReaches(val, cwd, reach, expandDepth + 1, namerefs, checkSub)) return true;
        const substituted = `${word.slice(0, i)}${val}${word.slice(close + 1)}`;
        if (
          substituted.length > 0
          && substituted !== val
          && substituted !== word
          && wordReaches(substituted, cwd, reach, expandDepth + 1, namerefs, checkSub)
        ) {
          return true;
        }
        return false;
      };
      if (expandDepth < 4 && testExpansionValue('')) return true;
      const paramMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(body);
      if (paramMatch !== null) {
        const paramName = paramMatch[0];
        let afterParam = paramName.length;
        if (body[afterParam] === '[') {
          const sub = scanShellSubscript(body, afterParam);
          if (sub === undefined) return true;
          const subInner = sub.text.slice(1, -1);
          if (
            arithExprWritesProtected(subInner, namerefs, arithOpts)
            || arithExprWritesProtected(shellWord(subInner), namerefs, arithOpts)
          ) {
            return true;
          }
          afterParam = sub.end;
        }
        const opChar = body[afterParam];
        const nextChar = body[afterParam + 1];
        // `${NAME:=...}` / `${NAME=...}` (including array subscripts `${NAME[0]:=...}`) writes `NAME`.
        if (/^[A-Za-z_]/.test(paramName)) {
          const isAssignOp = opChar === '=' || (opChar === ':' && nextChar === '=');
          if (isAssignOp && (isProtectedEnvName(paramName) || namerefs?.has(paramName) === true)) {
            return true;
          }
        }
        if (opChar === ':' && nextChar !== '-' && nextChar !== '=' && nextChar !== '+' && nextChar !== '?') {
          if (arithExprWritesProtected(body.slice(afterParam + 1), namerefs, arithOpts)) return true;
        }
        if (expandDepth < 4) {
          if (
            (opChar === ':' && (nextChar === '-' || nextChar === '=' || nextChar === '+' || nextChar === '?'))
            || opChar === '-' || opChar === '=' || opChar === '+' || opChar === '?'
          ) {
            const val = body.slice(afterParam + (opChar === ':' ? 2 : 1));
            if (testExpansionValue(val)) return true;
          } else if (opChar === '/') {
            const rep = extractParamReplacement(body, afterParam);
            if (testExpansionValue(rep)) return true;
          }
        }
      }
      i = close;
    }
  }
  for (const part of splitWordParts(word)) {
    const variants = expandBraceAlternations(part);
    if (variants === undefined) return true;
    for (const variant of variants) {
      const subParts = variants.length > 1 ? splitWordParts(variant) : [variant];
      for (const subPart of subParts) {
        for (const path of expandedPaths(subPart, cwd, reach.probe)) {
          if (pathReaches(path, reach) || OTHER_PROCESS.test(resolve(path))) return true;
        }
      }
    }
  }
  return false;
}

/** The program a path in command position really is: its real path's name when it can be read. */
function programName(word: string, cwd: string | undefined, reach: Reach): { readonly name: string; readonly path: string | undefined } {
  if (!word.includes('/') && !word.startsWith('~')) return { name: word, path: undefined };
  const path = expandedPaths(word, cwd, reach.probe)[0];
  if (path === undefined) return { name: basename(word), path: undefined };
  const real = reach.probe.realPath ? reach.probe.realPath(path) : path;
  return { name: PRODUCT_PROGRAMS.has(basename(real)) ? basename(real) : basename(path), path };
}

/** Whether a script file's text, run as a shell script or by an interpreter, reaches. */
function scriptReaches(path: string, shell: boolean, cwd: string | undefined, reach: Reach, depth: number): boolean {
  // With no way to read files handed in, only the words count (see reachesPastTheGate).
  if (reach.probe.readText === undefined) return false;
  const rawText = reach.probe.readText(path);
  // A script that cannot be read is not known not to reach: it counts.
  if (rawText === undefined) return true;
  const text = rawText.includes('\u0000') ? rawText.replace(/\u0000/g, '') : rawText;
  const firstLine = text.split('\n', 1)[0] ?? '';
  const isShell = shell || !firstLine.startsWith('#!') || /\b(?:ba|z|da|k|mk|fi|a)?sh\b/.test(firstLine);
  if (isShell) return textReaches(text, cwd, reach, depth + 1);
  return codeReaches(text, reach);
}

/** Whether commands run on the host: no working sandbox, so code this cannot resolve counts. */
function unsandboxed(reach: Reach): boolean {
  return reach.probe.sandboxed !== true;
}

/** Code of another language, read whole: matches when it names the product or its home, or (unsandboxed) builds a reach dynamically. */
function codeReaches(text: string, reach: Reach): boolean {
  return mentionsProduct(text, reach) || (unsandboxed(reach) && codeBuildsReach(text));
}

/** Code reaching the person's home by a path it builds (expanduser, HOME, `~/`), whatever it joins to it. */
const CODE_HOME = /expanduser\s*\(|\bhomedir\s*\(|Path\.home\s*\(|Dir\.home\b|getpwuid|expand_path\s*\(\s*['"]~|['"`]~\/|getenv\s*\(\s*['"]HOME['"]|environ(?:\.get)?\s*[[(]\s*['"]HOME['"]|process\.env\.HOME\b|process\.env\[\s*['"]HOME['"]|Bun\.env\.HOME\b|Deno\.env\.get\s*\(\s*['"]HOME|ENV\[\s*['"]HOME['"]|\$ENV\{\s*['"]?HOME|UserHomeDir|\$HOME\b/;
/** Code reading another process's environment, command line or memory. */
const CODE_PROC = /\/proc\/[^'"`\s]*(?:environ|cmdline|\/mem\b)|['"`]\/proc\/?['"`]/;
/** Code that starts another program. */
const CODE_RUNS = /\b(?:os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|subprocess\b|pty\.spawn|commands\.getoutput|child_process|execSync|spawnSync|execFile\w*|Bun\.spawn\w*|Bun\.\$|Deno\.(?:run|Command)|IO\.popen|Open3\b|Process\.spawn|Kernel\.(?:system|exec|spawn)|shell_exec|passthru|proc_open|Runtime\.getRuntime)\b|\bsystem\s*\(|\bpopen\s*\(|\bexec[lv]?p?e?\s*\(|%x[({[]|\bqx\s*[({[/]/;
/** Code that builds a name or a text at run time: joined pieces, decoded or reversed text, a format, an evaluation. */
const CODE_BUILT = /(['"])[^'"\n]*\1\s*(?:\+|\.\.?|,)\s*(['"])|\.join\s*\(|\bchr\s*\(|fromCharCode|\bb64decode|base64|\batob\s*\(|\.decode\s*\(|fromhex|unhexlify|\[::-1\]|\.reverse\s*\(|\bcodecs\b|rot13|\bpack\s*\(|\$\{|%\s*\(|\bf['"]|\.format\s*\(|\bsprintf\b|\bconcat\s*\(|\beval\s*\(|new Function\s*\(|\bcompile\s*\(/;

/**
 * Whether code of another language does what this classifier cannot follow, with no sandbox around it: reaches the
 * home by a path it builds, reads another process's environment, or starts a program whose name it builds at run time.
 */
function codeBuildsReach(text: string): boolean {
  if (CODE_HOME.test(text) || CODE_PROC.test(text)) return true;
  return CODE_RUNS.test(text) && CODE_BUILT.test(text);
}

const AWK_REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  'print', 'printf', 'return', 'else', 'do', 'case', 'in',
  'BEGIN', 'END', 'BEGINFILE', 'ENDFILE', 'switch',
]);

const AWK_CONTROL_PAREN_KEYWORDS: ReadonlySet<string> = new Set(['if', 'while', 'for']);

/**
 * Single-pass AWK lexical stripper: replaces `"..."` strings with `""`, strips `#...\n` comments
 * (without letting a trailing `\` inside a comment continue onto the next line), strips `/.../`
 * regex literals (with `\/` escapes and `[...]` classes, distinguished from `/` division by the
 * preceding token), and folds non-comment `\\\r?\n` line continuations to spaces.
 */
function stripAwkLiteralsAndComments(code: string): string {
  let out = '';
  let canStartRegex = true;
  let pendingControlParen = false;
  const parenStack: boolean[] = [];
  const len = code.length;
  for (let i = 0; i < len; i += 1) {
    const ch = code[i]!;
    if (ch === '\\' && (code[i + 1] === '\n' || (code[i + 1] === '\r' && code[i + 2] === '\n'))) {
      i += code[i + 1] === '\r' ? 2 : 1;
      out += ' ';
      continue;
    }
    if (ch === '#') {
      while (i + 1 < len && code[i + 1] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === '"') break;
        i += 1;
      }
      out += '""';
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (inClass) {
          if (c === '[' && (code[i + 1] === ':' || code[i + 1] === '.' || code[i + 1] === '=')) {
            const kind = code[i + 1]!;
            const endClass = code.indexOf(`${kind}]`, i + 2);
            if (endClass >= 0) {
              i = endClass + 2;
              continue;
            }
          }
          if (c === ']') inClass = false;
          i += 1;
          continue;
        }
        if (c === '[') {
          inClass = true;
          i += 1;
          if (i < len && code[i] === '^') i += 1;
          if (i < len && code[i] === ']') i += 1;
          continue;
        }
        if (c === '/') break;
        i += 1;
      }
      out += ' ';
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      out += ch;
      continue;
    }
    if (ch === '\n') {
      out += ch;
      canStartRegex = true;
      pendingControlParen = false;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_]/.test(code[end]!)) end += 1;
      const ident = code.slice(i, end);
      out += ident;
      canStartRegex = AWK_REGEX_PRECEDING_KEYWORDS.has(ident);
      pendingControlParen = AWK_CONTROL_PAREN_KEYWORDS.has(ident);
      i = end - 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(code[i + 1]!))) {
      let end = i + 1;
      while (end < len && /[0-9A-Za-z_.]/.test(code[end]!)) end += 1;
      out += code.slice(i, end);
      canStartRegex = false;
      pendingControlParen = false;
      i = end - 1;
      continue;
    }
    if (ch === '(') {
      out += ch;
      parenStack.push(pendingControlParen);
      pendingControlParen = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      out += ch;
      canStartRegex = parenStack.pop() ?? false;
      pendingControlParen = false;
      continue;
    }
    if (ch === ']') {
      out += ch;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
      out += ch + code[i + 1]!;
      i += 1;
      pendingControlParen = false;
      continue;
    }
    out += ch;
    canStartRegex = true;
    pendingControlParen = false;
  }
  return out;
}

/** Whether awk code runs a program, reads a file it names itself, or writes one (what its input files are not). */
function awkCodeReaches(code: string): boolean {
  const stripped = stripAwkLiteralsAndComments(code);
  return /\bsystem\s*\(|\|&?\s*getline|\bgetline(?:\s+[^<>;|}&{\n]+)?\s*</.test(stripped)
    || /\bprint[f]?\b[^;}]*[|>]/.test(stripped)
    || /\b(?:ARGV|SYMTAB|FUNCTAB|ENVIRON)\b|@[A-Za-z_]|\bclose\s*\(/.test(stripped);
}

/** A path as it really is, through the probe. */
function realOf(path: string, reach: Reach): string {
  return reach.probe.realPath ? reach.probe.realPath(path) : path;
}

/** Whether a folder holds a GoodVibes home (that home is inside it, or it is inside that home). */
function holdsAHome(folder: string, reach: Reach, skipHidden = false): boolean {
  const real = realOf(folder, reach);
  return reach.homes.some((home) => {
    if (inside(folder, home) || inside(real, home)) return true;
    for (const base of [folder, real]) {
      if (!inside(home, base)) continue;
      // A reader that leaves hidden folders out never gets to a home behind one.
      if (skipHidden && relative(base, home).split(sep).some((segment) => segment.startsWith('.'))) continue;
      return true;
    }
    return false;
  });
}

/** Whether a mount's source is the person's home, a folder above it, or a folder holding a GoodVibes home. */
function mountExposes(source: string, cwd: string | undefined, reach: Reach): boolean {
  if (/[$`]/.test(source)) return true;
  const paths = expandedPaths(source, cwd, reach.probe);
  if (paths.length === 0) return true;
  const home = reach.probe.home;
  return paths.some((path) =>
    holdsAHome(path, reach) || (home !== undefined && (inside(home, path) || inside(home, realOf(path, reach)))),
  );
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\'')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Whether a host `ssh` is given is this machine, or one this cannot name. */
function hostIsThisMachine(host: string, reach: Reach): boolean {
  const unquoted = stripMatchingQuotes(host);
  if (/[$`]/.test(unquoted)) return true;
  const withoutScheme = unquoted.replace(/^ssh:\/\//i, '').replace(/\/.*$/, '');
  const withoutUser = withoutScheme.replace(/^.*@/, '');
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(withoutUser);
  const rawBare = (
    bracketed
      ? bracketed[1]!
      : withoutUser.includes(':') && withoutUser.indexOf(':') !== withoutUser.lastIndexOf(':')
        ? withoutUser
        : withoutUser.replace(/:\d+$/, '')
  ).replace(/%.*$/, '').toLowerCase();
  if (rawBare === '') return false;
  let canonical = rawBare;
  try {
    const parsed = new URL(`http://${rawBare.includes(':') ? `[${rawBare}]` : rawBare}`);
    canonical = parsed.hostname.toLowerCase();
    if (canonical.startsWith('[') && canonical.endsWith(']')) {
      canonical = canonical.slice(1, -1);
    }
  } catch { /* keep rawBare */ }
  const bare = canonical.replace(/\.+$/, '');
  if (bare === '') return false;
  if (
    bare === 'localhost'
    || bare.startsWith('localhost.')
    || bare.endsWith('.localhost')
    || bare === '::1'
    || bare === '::'
    || bare === '0.0.0.0'
    || /^127\./.test(bare)
    || /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/.test(bare)
    || bare === '0'
  ) {
    return true;
  }
  return (reach.probe.hostNames ?? []).some((name) => {
    const lower = name.toLowerCase().replace(/\.+$/, '');
    return lower === bare || lower.split('.')[0] === bare;
  });
}

/** Parses CSV fields of a container `--mount` value honoring quoted values (`""` unescaped to `"`), returning `null` on unclosed quotes. */
function parseContainerMountSources(mount: string): readonly string[] | null {
  const fields: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < mount.length; i += 1) {
    const ch = mount[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (mount[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      fields.push(field);
      field = '';
      continue;
    }
    field += ch;
  }
  if (inQuotes) return null;
  fields.push(field);
  const sources: string[] = [];
  for (const entry of fields) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim().toLowerCase();
    if (key === 'source' || key === 'src') {
      sources.push(stripMatchingQuotes(entry.slice(eq + 1)));
    }
  }
  return sources;
}

/** `mosh` long options that consume a following value token when written without `=`. */
const MOSH_VALUE_LONG_OPTIONS: ReadonlySet<string> = new Set([
  '--port', '--bind-server', '--family', '--predict', '--experimental-remote-ip',
]);

/** Whether a remote-shell command runs a local command via `-F`/`-o` or `mosh` `--ssh`/`--client`/`--server`, jumps through this machine via `-J`, or connects to this machine. */
function remoteShellReaches(name: string, rest: readonly string[], reach: Reach): boolean {
  let host: string | undefined;
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at]!;
    if (word === '--') {
      host = rest[at + 1];
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      host = word;
      break;
    }
    if (word.startsWith('--')) {
      if (name === 'mosh') {
        if (
          word === '--ssh' || word.startsWith('--ssh=')
          || word === '--client' || word.startsWith('--client=')
          || word === '--server' || word.startsWith('--server=')
        ) {
          return true;
        }
        if (MOSH_VALUE_LONG_OPTIONS.has(word)) {
          at += 1;
        }
      }
      continue;
    }
    for (let i = 1; i < word.length; i += 1) {
      const flag = word[i]!;
      if (flag === 'F') return true;
      if (flag === 'o') {
        const optVal = i < word.length - 1 ? word.slice(i + 1) : (rest[++at] ?? '');
        if (SSH_EXEC_OPTION.test(optVal)) return true;
        const kv = /^\s*([A-Za-z0-9]+)\s*(?:=|\s+)\s*(.+)$/.exec(optVal);
        if (kv !== null) {
          const optKey = kv[1]!.toLowerCase();
          const optArg = stripMatchingQuotes(kv[2]!);
          if (optKey === 'hostname' && hostIsThisMachine(optArg, reach)) return true;
          if (optKey === 'proxyjump' && optArg.split(',').some((hop) => hostIsThisMachine(hop.trim(), reach))) return true;
        }
        break;
      }
      if (flag === 'J') {
        const jumpVal = i < word.length - 1 ? word.slice(i + 1) : (rest[++at] ?? '');
        if (jumpVal.split(',').some((hop) => hostIsThisMachine(hop.trim(), reach))) return true;
        break;
      }
      if (SSH_VALUE_FLAGS.has(flag) || (name === 'autossh' && flag === 'M')) {
        if (i === word.length - 1) at += 1;
        break;
      }
    }
  }
  return host !== undefined && hostIsThisMachine(host, reach);
}

/** A glob pattern as a test of one name (`*`, `?`, `[...]`). */
function globMatches(pattern: string, name: string): boolean {
  const source = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try { return new RegExp(`^${source}$`).test(name); } catch { return false; }
}

/** Whether grep's own options leave the GoodVibes home folders out (`grep --exclude-dir=.goodvibes`). */
function leavesHomesOut(words: readonly string[], reach: Reach): boolean {
  const names = new Set(reach.homes.map((home) => basename(home)).concat(['.goodvibes']));
  const excluded: string[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at]!;
    if (word === '--') break;
    if (word.startsWith('--exclude-dir=')) {
      excluded.push(word.slice('--exclude-dir='.length));
      continue;
    }
    if (word === '--exclude-dir') {
      if (words[at + 1] !== undefined) excluded.push(words[++at]!);
      continue;
    }
    if (GREP_VALUE_LONG_OPTIONS.has(word)) {
      at += 1;
      continue;
    }
    if (word.startsWith('--')) continue;
    if (word.startsWith('-') && word.length > 1) {
      for (let i = 1; i < word.length; i += 1) {
        if (GREP_VALUE_SHORT_FLAGS.has(word[i]!)) {
          if (i === word.length - 1) at += 1;
          break;
        }
      }
    }
  }
  return [...names].every((name) => excluded.some((pattern) => globMatches(pattern, name)));
}

/** Whether a reader of folders reads all the way down, by its own options. */
function readsRecursively(name: string, rest: readonly string[]): boolean {
  if (['rg', 'ag', 'ack', 'find'].includes(name)) return true;
  if (['grep', 'egrep', 'fgrep'].includes(name)) {
    const grepOtherForD = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'D']);
    return rest.some((word) => /^-[a-zA-Z]*[rR]/.test(word) || word === '--recursive' || word === '--dereference-recursive' || /^--directories=recurse$/.test(word))
      || rest.some((word, at) => matchShortValueFlag(word, rest[at + 1], 'd', grepOtherForD)?.value === 'recurse');
  }
  if (name === 'tar' || name === 'bsdtar') {
    const first = rest[0] ?? '';
    return /^[a-zA-Z]*[cru]/.test(first)
      || rest.some((word) => /^-[a-zA-Z]*[cru]/.test(word) || ['--create', '--append', '--update'].includes(word));
  }
  if (name === '7z') return rest[0] === 'a' || rest[0] === 'u';
  if (name === 'zip' || name === 'scp') return rest.some((word) => /^-[a-zA-Z]*r/.test(word) || word === '--recurse-paths');
  if (name === 'cp' || name === 'rsync') return rest.some((word) => /^-[a-zA-Z]*[rRa]/.test(word) || ['--recursive', '--archive'].includes(word));
  return false;
}

const RG_VALUE_LONG_OPTIONS: ReadonlySet<string> = new Set([
  '--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--type-add', '--type-clear',
  '--after-context', '--before-context', '--context', '--max-count', '--max-depth', '--threads',
  '--color', '--encoding', '--pre', '--pre-glob', '--replace', '--sort', '--sortr',
  '--context-separator', '--field-context-separator', '--field-match-separator', '--ignore-file',
  '--max-columns', '--max-filesize', '--path-separator', '--engine',
]);
const RG_VALUE_SHORT_FLAGS: ReadonlySet<string> = new Set(['e', 'f', 'g', 't', 'T', 'A', 'B', 'C', 'm', 'j', 'E', 'r', 'M']);

/**
 * Expands a recursive-read directory operand (handling `${...}` defaults/alternations,
 * dynamic `$`/`\`` fail-closed, brace alternations `{a,b}`, and globs) and reports
 * whether it crosses a GoodVibes home or fails closed.
 */
function expandRecursiveOperand(
  word: string,
  baseCwd: string | undefined,
  reach: Reach,
  hiddenSkipped: boolean,
  failClosedOnDynamic = true,
  expandDepth = 0,
): { readonly crosses: boolean; readonly paths: readonly string[] } {
  if (word.includes('${')) {
    for (let i = 0; i < word.length; i += 1) {
      if (word[i] !== '$' || word[i + 1] !== '{') continue;
      const close = findParamExpansionClose(word, i, false);
      if (close < 0) return { crosses: true, paths: [] };
      const body = word.slice(i + 2, close);
      if (expandDepth < 4) {
        const opMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])(?:\[[^\]]*\])?(?::[-=+?]|[-=+?])([\s\S]*)$/.exec(body);
        if (opMatch !== null) {
          const val = opMatch[1]!;
          if (val.length > 0 && expandRecursiveOperand(val, baseCwd, reach, hiddenSkipped, failClosedOnDynamic, expandDepth + 1).crosses) {
            return { crosses: true, paths: [] };
          }
          const substituted = `${word.slice(0, i)}${val}${word.slice(close + 1)}`;
          if (substituted !== val && expandRecursiveOperand(substituted, baseCwd, reach, hiddenSkipped, failClosedOnDynamic, expandDepth + 1).crosses) {
            return { crosses: true, paths: [] };
          }
        }
      }
      i = close;
    }
  }
  if (HOME_VARIABLES.test(word) || (failClosedOnDynamic && /[$`]/.test(word))) {
    return { crosses: true, paths: [] };
  }
  const variants = expandBraceAlternations(word);
  if (variants === undefined) {
    return { crosses: true, paths: [] };
  }
  const paths: string[] = [];
  for (const variant of variants) {
    for (const expanded of expandedPaths(variant, baseCwd, reach.probe)) {
      if (holdsAHome(expanded, reach, hiddenSkipped) || pathReaches(expanded, reach)) {
        return { crosses: true, paths: [] };
      }
      paths.push(expanded);
    }
  }
  return { crosses: false, paths };
}

/**
 * Whether a recursive read crosses a GoodVibes home: a folder it reads holds one (the person's home itself, `/`), or no
 * folder is named and the one it starts in does. Leaving the home out by its own options does not count.
 */
function recursiveReadCrosses(name: string, rest: readonly string[], cwd: string | undefined, reach: Reach): boolean {
  if (!readsRecursively(name, rest)) return false;
  if (['grep', 'egrep', 'fgrep'].includes(name) && leavesHomesOut(rest, reach)) return false;
  const skipHidden = SKIP_HIDDEN.get(name);
  const hiddenSkipped = skipHidden !== undefined && !rest.some((word) => skipHidden.test(word));
  const folders: string[] = [];
  if (name === 'tar' || name === 'bsdtar') {
    const tarOtherForC = new Set(['f', 'T', 'X', 'b', 'L', 'I']);
    const tarOtherForF = new Set(['C', 'T', 'X', 'b', 'L', 'I']);
    let tarCwd = cwd;
    let at = 0;
    let skipArchiveNext = false;
    // Traditional bundled tar key without leading `-` (`tar cf archive.tar dir`).
    if (rest.length > 0 && !rest[0]!.startsWith('-') && /^[a-zA-Z]+$/.test(rest[0]!)) {
      if (rest[0]!.includes('f')) skipArchiveNext = true;
      at = 1;
    }
    let afterDoubleDash = false;
    for (; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (skipArchiveNext) {
        skipArchiveNext = false;
        continue;
      }
      if (!afterDoubleDash && word === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        let dirVal: string | undefined;
        if (word === '--directory') {
          dirVal = rest[++at];
        } else if (word.startsWith('--directory=')) {
          dirVal = word.slice('--directory='.length);
        } else {
          const shortC = matchShortValueFlag(word, rest[at + 1], 'C', tarOtherForC);
          if (shortC !== undefined) {
            dirVal = shortC.value;
            if (!shortC.attached) at += 1;
          }
        }
        if (dirVal !== undefined) {
          const dirResult = expandRecursiveOperand(dirVal, tarCwd, reach, hiddenSkipped);
          if (dirResult.crosses || dirResult.paths.length === 0) return true;
          folders.push(...dirResult.paths);
          tarCwd = dirResult.paths[0];
          continue;
        }
        if (word === '--file') {
          at += 1;
          continue;
        }
        if (word.startsWith('--file=')) {
          continue;
        }
        const shortF = matchShortValueFlag(word, rest[at + 1], 'f', tarOtherForF);
        if (shortF !== undefined) {
          if (!shortF.attached) at += 1;
          continue;
        }
        if (word.startsWith('-')) continue;
      }
      if (word !== '') {
        const opResult = expandRecursiveOperand(word, tarCwd, reach, hiddenSkipped);
        if (opResult.crosses) return true;
        folders.push(...opResult.paths);
      }
    }
    if (folders.length === 0 && tarCwd !== undefined) folders.push(tarCwd);
    return folders.some((folder) => holdsAHome(folder, reach, hiddenSkipped));
  }

  let dirOperands: Array<{ readonly word: string; readonly failClosedOnDynamic: boolean }> = [];
  if (['grep', 'egrep', 'fgrep'].includes(name)) {
    let hasExplicitPattern = false;
    let afterDoubleDash = false;
    const positionals: string[] = [];
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (!afterDoubleDash && word === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && word.startsWith('-') && word !== '-') {
        if (word === '--regexp' || word === '--file') { hasExplicitPattern = true; at += 1; continue; }
        if (word.startsWith('--regexp=') || word.startsWith('--file=')) { hasExplicitPattern = true; continue; }
        if (GREP_VALUE_LONG_OPTIONS.has(word)) { at += 1; continue; }
        if (word.startsWith('--')) continue;
        for (let i = 1; i < word.length; i += 1) {
          const flag = word[i]!;
          if (flag === 'e' || flag === 'f') hasExplicitPattern = true;
          if (GREP_VALUE_SHORT_FLAGS.has(flag)) {
            if (i === word.length - 1) at += 1;
            break;
          }
        }
        continue;
      }
      if (word !== '') positionals.push(word);
    }
    dirOperands = positionals.map((word, pos) => ({ word, failClosedOnDynamic: hasExplicitPattern || pos > 0 }));
  } else if (['rg', 'ag', 'ack'].includes(name)) {
    let hasExplicitPattern = false;
    let afterDoubleDash = false;
    const positionals: string[] = [];
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (!afterDoubleDash && word === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && word.startsWith('-') && word !== '-') {
        if (word === '--files') { hasExplicitPattern = true; continue; }
        if (word === '--regexp' || word === '--file') { hasExplicitPattern = true; at += 1; continue; }
        if (word.startsWith('--regexp=') || word.startsWith('--file=')) { hasExplicitPattern = true; continue; }
        if (RG_VALUE_LONG_OPTIONS.has(word)) { at += 1; continue; }
        if (word.startsWith('--')) continue;
        for (let i = 1; i < word.length; i += 1) {
          const flag = word[i]!;
          if (flag === 'e' || flag === 'f') hasExplicitPattern = true;
          if (RG_VALUE_SHORT_FLAGS.has(flag)) {
            if (i === word.length - 1) at += 1;
            break;
          }
        }
        continue;
      }
      if (word !== '') positionals.push(word);
    }
    dirOperands = positionals.map((word, pos) => ({ word, failClosedOnDynamic: hasExplicitPattern || pos > 0 }));
  } else if (name === 'find') {
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (word === '-D') { at += 1; continue; }
      if (word === '-H' || word === '-L' || word === '-P' || /^-O/.test(word)) continue;
      if (word === '--') { continue; }
      if (word.startsWith('-') || word === '(' || word === ')' || word === '!' || word === ',') break;
      if (word !== '') dirOperands.push({ word, failClosedOnDynamic: true });
    }
  } else if (name === 'cp' || name === 'rsync' || name === 'scp') {
    let hasTargetDir = false;
    let afterDoubleDash = false;
    const positionals: string[] = [];
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (!afterDoubleDash && word === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && word.startsWith('-') && word !== '-') {
        if (name === 'cp' && (word === '-t' || word === '--target-directory')) { hasTargetDir = true; at += 1; continue; }
        if (name === 'cp' && (word.startsWith('--target-directory=') || /^-[a-zA-Z]*t/.test(word))) { hasTargetDir = true; continue; }
        continue;
      }
      if (word !== '') positionals.push(word);
    }
    const sources = hasTargetDir || positionals.length <= 1 ? positionals : positionals.slice(0, -1);
    dirOperands = sources.map((word) => ({ word, failClosedOnDynamic: true }));
  } else if (name === 'zip' || name === '7z') {
    const startAt = name === '7z' ? 1 : 0;
    const positionals = rest.slice(startAt).filter((word) => !word.startsWith('-') && word !== '');
    dirOperands = positionals.slice(1).map((word) => ({ word, failClosedOnDynamic: true }));
  } else {
    dirOperands = rest.filter((word) => !word.startsWith('-') && word !== '').map((word) => ({ word, failClosedOnDynamic: true }));
  }

  for (const operand of dirOperands) {
    const res = expandRecursiveOperand(operand.word, cwd, reach, hiddenSkipped, operand.failClosedOnDynamic);
    if (res.crosses) return true;
    folders.push(...res.paths);
  }
  if (folders.length === 0 && cwd !== undefined) folders.push(cwd);
  return folders.some((folder) => holdsAHome(folder, reach, hiddenSkipped));
}

/** Whether a `git` command sets or uses, for this run or for good, a configuration key or subcommand flag whose value git runs. */
function gitRunsConfigured(rest: readonly string[]): boolean {
  const gitConfigPairRuns = (pair: string | undefined): boolean => {
    if (pair === undefined) return true;
    const key = (pair.split('=')[0] ?? '').trim().toLowerCase();
    if (key === '' || /[$`]/.test(key)) return true;
    return GIT_RUNNING_KEYS.test(key);
  };
  let at = 0;
  for (; at < rest.length; at += 1) {
    const word = rest[at]!;
    const pair = word === '-c' || word === '--config-env' ? rest[++at] : word.startsWith('--config-env=') ? word.slice('--config-env='.length) : /^-c./.test(word) ? word.slice(2) : undefined;
    if (pair !== undefined || word === '-c' || word === '--config-env') {
      if (gitConfigPairRuns(pair)) return true;
      continue;
    }
    if (word === '--exec-path' || word.startsWith('--exec-path=')) return word !== '--exec-path' || rest[at + 1] !== undefined;
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--list-cmds', '--attr-source'].includes(word)) { at += 1; continue; }
    if (word.startsWith('-')) continue;
    break;
  }
  const sub = rest[at];
  if (sub === undefined) return false;
  const subArgs = rest.slice(at + 1);
  if (sub === 'config') {
    const valued = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url']);
    const readFlags = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', '--unset', '--unset-all', '--remove-section']);
    const shortValueFlags = new Set(['f']);
    const plain: string[] = [];
    let reads = false;
    let renameSection = false;
    let afterDoubleDash = false;
    for (let index = 0; index < subArgs.length; index += 1) {
      const word = subArgs[index]!;
      if (afterDoubleDash) {
        plain.push(word);
        continue;
      }
      if (word === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (word === '-e' || word === '--edit' || hasShortBoolFlag(word, 'e', shortValueFlags)) {
        return true;
      }
      if (word === '--rename-section') {
        renameSection = true;
        continue;
      }
      if (readFlags.has(word) || hasShortBoolFlag(word, 'l', shortValueFlags)) {
        reads = true;
        continue;
      }
      if (valued.has(word)) {
        index += 1;
        continue;
      }
      const shortF = matchShortValueFlag(word, subArgs[index + 1], 'f', new Set());
      if (shortF !== undefined) {
        index += shortF.step - 1;
        continue;
      }
      if (word.startsWith('-') && word !== '-') continue;
      plain.push(word);
    }
    if (plain[0] === 'edit') return true;
    if (renameSection || plain[0] === 'rename-section') {
      const args = plain[0] === 'rename-section' ? plain.slice(1) : plain;
      const targetSection = args[1];
      if (targetSection === undefined || /[$`]/.test(targetSection)) return true;
      const prefix = (targetSection.split('.')[0] ?? '').trim().toLowerCase();
      return prefix === '' || GIT_RUNNING_SECTIONS.has(prefix);
    }
    const words = ['set', 'get', 'unset', 'list', 'remove-section'].includes(plain[0] ?? '') ? plain.slice(1) : plain;
    const sets = plain[0] === 'set' || (!reads && plain[0] !== 'get' && plain[0] !== 'list' && plain[0] !== 'unset' && plain[0] !== 'remove-section' && words.length >= 2);
    if (!sets) return false;
    const key = (words[0] ?? '').trim().toLowerCase();
    return key === '' || /[$`]/.test(key) || GIT_RUNNING_KEYS.test(key);
  }
  if (sub === 'filter-branch') return true;
  if (sub === 'submodule') {
    for (let index = 0; index < subArgs.length; index += 1) {
      const word = subArgs[index]!;
      if (word === '--') {
        return subArgs[index + 1] === 'foreach';
      }
      if (word.startsWith('-')) continue;
      return word === 'foreach';
    }
    return false;
  }
  if (sub === 'bisect') {
    const action = subArgs.find((word) => !word.startsWith('-'));
    return action === 'run';
  }
  const cloneOtherForU = new Set(['o', 'b', 'c', 'j']);
  const cloneOtherForC = new Set(['o', 'b', 'u', 'j']);
  const lsRemoteOtherForU: ReadonlySet<string> = new Set();
  const rebaseOtherForX = new Set(['C', 's', 'X', 'S']);
  const difftoolOtherForX = new Set(['t']);
  for (let index = 0; index < subArgs.length; index += 1) {
    const word = subArgs[index]!;
    if (word === '--') break;
    if (
      word === '--upload-pack' || word.startsWith('--upload-pack=')
      || word === '--receive-pack' || word.startsWith('--receive-pack=')
    ) {
      return true;
    }
    if (
      (sub === 'clone' || sub === 'init')
      && (word === '--template' || word.startsWith('--template='))
    ) {
      return true;
    }
    if (
      (sub === 'push' || sub === 'send-pack' || sub === 'archive' || sub === 'rebase')
      && (word === '--exec' || word.startsWith('--exec='))
    ) {
      return true;
    }
    if (sub === 'difftool') {
      if (word === '--extcmd' || word.startsWith('--extcmd=')) return true;
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', difftoolOtherForX) !== undefined) return true;
    }
    if (sub === 'rebase') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', rebaseOtherForX) !== undefined) return true;
    }
    if (sub === 'ls-remote') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', lsRemoteOtherForU) !== undefined) return true;
    }
    if (sub === 'clone') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', cloneOtherForU) !== undefined) return true;
      if (word === '-c' || word === '--config') {
        if (gitConfigPairRuns(subArgs[index + 1])) return true;
        index += 1;
        continue;
      }
      if (word.startsWith('--config=')) {
        if (gitConfigPairRuns(word.slice('--config='.length))) return true;
        continue;
      }
      const shortC = matchShortValueFlag(word, subArgs[index + 1], 'c', cloneOtherForC);
      if (shortC !== undefined) {
        if (gitConfigPairRuns(shortC.value)) return true;
        index += shortC.step - 1;
        continue;
      }
    }
  }
  return false;
}

/** Environment a command is started with that makes any program run more code (a preloaded library, git's own config). */
const RUNS_MORE_CODE = /^(?:LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|GCONV_PATH|GLIBC_TUNABLES|BASH_FUNC_.+|PYTHONPATH|NODE_PATH|PERL5LIB|RUBYLIB|CARGO_BUILD_RUSTC_WRAPPER|RUSTC_WRAPPER|BASH_ENV|ENV|PROMPT_COMMAND|NODE_OPTIONS|PERL5OPT|PYTHONSTARTUP|RUBYOPT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_SSH|GIT_SSH_COMMAND|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_TEMPLATE_DIR)$/i;

/**
 * Whether code of another language starts a product program (its name alone in quotes, or followed by one of its
 * verbs), names a GoodVibes home's directory, its variables or the model's mark. Code that merely mentions the product
 * (a project that is GoodVibes itself imports `@goodvibes/...`) does not count.
 */
function mentionsProduct(text: string, reach: Reach): boolean {
  return /(['"`])goodvibes(?:-agent|-daemon)?\1/.test(text)
    || /\bgoodvibes(?:-agent|-daemon)?\s+(?:do|find|run|serve|pair|secrets|config|permissions|capabilities)\b/.test(text)
    || HOME_VARIABLES.test(text) || PRODUCT_MARK.test(text)
    || reach.homes.some((home) => text.includes(home));
}

/** Per-launcher option flags that consume the next word as their value. */
const LAUNCHER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ['sudo', new Set([
    '-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D', '-R', '-T',
    '--user', '--group', '--chdir', '--prompt', '--command-timeout', '--close-from', '--host', '--other-user', '--role', '--type', '--chroot',
  ])],
  ['doas', new Set(['-u', '-C'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['timeout', new Set(['-s', '-k', '--signal', '--kill-after'])],
  ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
  ['ionice', new Set(['-c', '-n', '-p', '--class', '--classdata'])],
  ['exec', new Set(['-a'])],
  ['chrt', new Set(['-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'])],
  ['caffeinate', new Set(['-w', '-t'])],
]);

/** Value-taking options for `bun` and `deno` before a subcommand/script operand. */
const BUN_DENO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd',
  '--env-file',
  '--config',
  '-F',
  '--filter',
  '--shell',
  '--port',
  '--conditions',
  '--define',
  '-d',
  '--loader',
  '-l',
  '--tsconfig-override',
  '--title',
  '--import-map',
  '--lock',
  '--ext',
  '--cert',
  '--location',
  '--seed',
  '--log-level',
  '--main-fields',
  '--extension-order',
  '--jsx-factory',
  '--jsx-fragment',
  '--jsx-import-source',
  '--jsx-runtime',
  '--console-depth',
  '--drop',
  '--feature',
  '--install',
  '--unhandled-rejections',
  '--dns-result-order',
  '--max-http-header-size',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--cpu-prof-dir',
  '--heap-prof-name',
  '--heap-prof-dir',
  '--cron-title',
  '--cron-period',
  '--v8-flags',
  '--node-modules-dir',
  '--ca-file',
  '--tls-cipher-list',
]);

/** Known boolean options for `bun` and `deno` that never consume a following token as a value. */
const BUN_DENO_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--silent',
  '--bun',
  '-b',
  '--watch',
  '--hot',
  '--smol',
  '--no-clear-screen',
  '--no-env-file',
  '--no-install',
  '--no-macros',
  '--prefer-offline',
  '--prefer-latest',
  '--no-check',
  '--no-prompt',
  '--no-lock',
  '--no-remote',
  '--no-npm',
  '--no-config',
  '--cached-only',
  '--quiet',
  '-q',
  '-v',
  '-V',
  '--version',
  '-h',
  '--help',
  '-A',
  '--allow-all',
  '--unstable',
  '--inspect',
  '--inspect-wait',
  '--inspect-brk',
]);

/** Per-interpreter leading flags that strictly require a separate value token. */
const EMPTY_FLAG_SET: ReadonlySet<string> = new Set();
const PYTHON_VALUE_FLAGS: ReadonlySet<string> = new Set(['-W', '-X']);
const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I']);
const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-C']);
const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set(['-C', '--conditions', '--inspect-port']);

/** Shared and per-interpreter known boolean options that never consume the following token. */
const INTERPRETER_SHARED_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-v', '-V', '--version', '-h', '--help', '-q', '--quiet', '-i', '-s', '-S', '-u', '-B', '-w', '-t', '-T', '-a', '-n', '-b',
  '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-deprecation', '--enable-source-maps',
  '--experimental-strip-types', '--preserve-symlinks', '--preserve-symlinks-main', '--test', '--watch', '--check',
]);
const PYTHON_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-O', '-I']);
const PERL_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W', '-X', '-C']);
const RUBY_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W']);

/** Known benign non-executing subcommands for `bun` and `deno`. */
const BUN_BENIGN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'test', 'install', 'i', 'add', 'remove', 'rm', 'update', 'outdated', 'link', 'unlink',
  'pm', 'build', 'init', 'create', 'upgrade', 'completions', 'help', 'info', 'audit',
  'why', 'patch', 'patch-commit', 'publish', 'whoami', 'login', 'logout', 'feedback', 'ci',
]);

const DENO_BENIGN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'test', 'check', 'fmt', 'lint', 'doc', 'info', 'bench', 'compile', 'bundle', 'cache',
  'install', 'add', 'remove', 'outdated', 'update', 'uninstall', 'init', 'completions',
  'types', 'upgrade', 'help', 'task', 'publish', 'clean', 'coverage', 'jupyter', 'serve', 'lsp',
]);

/**
 * Walks leading `bun`/`deno` options and their option values, updating `cwd` on
 * `--cwd <dir>` / `--cwd=<dir>` via `applyWrapperChdir` (returning `null` to
 * fail closed on dynamic, empty, or reaching directories) and noting when an
 * unrecognized option without `=` may have consumed a value token.
 */
function scanBunDenoOptions(
  words: readonly string[],
  startCwd: string | undefined,
  reach: Reach,
): { readonly index: number; readonly cwd: string | undefined; readonly hasUnrecognizedFlag: boolean } | null {
  let cwd = startCwd;
  let at = 0;
  let hasUnrecognizedFlag = false;
  while (at < words.length) {
    const word = words[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      break;
    }
    if (word === '--cwd') {
      const nextCwd = applyWrapperChdir(words[at + 1], cwd, reach);
      if (nextCwd === null) return null;
      cwd = nextCwd;
      at += 2;
      continue;
    }
    if (word.startsWith('--cwd=')) {
      const nextCwd = applyWrapperChdir(word.slice('--cwd='.length), cwd, reach);
      if (nextCwd === null) return null;
      cwd = nextCwd;
      at += 1;
      continue;
    }
    if (consumesNextValueFlag(word, BUN_DENO_VALUE_FLAGS)) {
      at += 2;
      continue;
    }
    if (!word.includes('=') && !BUN_DENO_BOOL_FLAGS.has(word)) {
      hasUnrecognizedFlag = true;
    }
    at += 1;
  }
  return { index: at, cwd, hasUnrecognizedFlag };
}

/** Whether `bun x` / `bunx` executes a product-reaching command, runs `-p`/`--package`, or runs arbitrary package code unsandboxed. */
function bunXReaches(
  args: readonly string[],
  startCwd: string | undefined,
  reach: Reach,
  depth: number,
  inputArgs = false,
  state?: SegmentWalkState,
): boolean {
  if (args.length > 0 && args.every((word) => BENIGN_INTERPRETER_QUERY_FLAGS.has(word))) return false;
  let cwd = startCwd;
  let at = 0;
  const bunXBoolFlags = new Set(['--bun', '-b', '--yes', '-y', '--no-install', '--silent', '--prefer-offline', '--prefer-latest', '-h', '--help', '-v', '-V', '--version']);
  while (at < args.length) {
    const word = args[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') break;
    if (word === '-p' || word === '--package' || word.startsWith('--package=') || /^-p./.test(word)) {
      return true;
    }
    if (word === '--cwd') {
      const nextCwd = applyWrapperChdir(args[at + 1], cwd, reach);
      if (nextCwd === null) return true;
      cwd = nextCwd;
      at += 2;
      continue;
    }
    if (word.startsWith('--cwd=')) {
      const nextCwd = applyWrapperChdir(word.slice('--cwd='.length), cwd, reach);
      if (nextCwd === null) return true;
      cwd = nextCwd;
      at += 1;
      continue;
    }
    if (consumesNextValueFlag(word, BUN_DENO_VALUE_FLAGS)) {
      at += 2;
      continue;
    }
    if (word.includes('=') || bunXBoolFlags.has(word)) {
      at += 1;
      continue;
    }
    // An unrecognized option before the executed command may take a value or specify a package: fail closed.
    return true;
  }
  const execTail = args.slice(at);
  if (execTail.length === 0) return true;
  if (execTail.some((word) => wordReaches(word, cwd, reach))) return true;
  if (commandReaches(execTail, 0, cwd, reach, depth + 1, inputArgs, undefined, state)) return true;
  return unsandboxed(reach);
}

/** Resolves a wrapper working-directory flag (`env -C`, `sudo -D`) or returns null to fail closed on dynamic/empty/reaching targets. */
function applyWrapperChdir(dir: string | undefined, cwd: string | undefined, reach: Reach): string | null {
  if (dir === undefined || dir.trim() === '' || /[$`]/.test(dir) || HOME_VARIABLES.test(dir)) return null;
  if (dir.startsWith('~')) {
    const expanded = expandedPaths(dir, cwd, reach.probe)[0];
    if (expanded === undefined || pathReaches(expanded, reach)) return null;
    return expanded;
  }
  if (cwd === undefined && !isAbsolute(dir)) return null;
  const nextCwd = isAbsolute(dir) ? resolve(dir) : resolve(cwd!, dir);
  if (pathReaches(nextCwd, reach)) return null;
  return nextCwd;
}

/** Cross-segment shell nesting state tracked across segments of a single command text. */
interface SegmentWalkState {
  caseDepth: number;
  pendingCaseIn: boolean;
  readonly namerefs: Set<string>;
  readonly integers: Set<string>;
  readonly findPlaceholder?: boolean | undefined;
}

/** Whether one segment's words reach, starting at the program position `start`. */
function commandReaches(
  words: readonly string[],
  start: number,
  cwd: string | undefined,
  reach: Reach,
  depth: number,
  inputArgs = false,
  rawWords?: readonly string[],
  state: SegmentWalkState = { caseDepth: 0, pendingCaseIn: false, namerefs: new Set(), integers: new Set() },
): boolean {
  if (depth > MAX_DEPTH) return true;
  let index = start;
  let cwdChanged = false;
  let consumedLauncher = false;
  let sawCompoundKeyword = false;
  let sawCasePattern = false;
  const hasFindPlaceholder = (text: string): boolean => state.findPlaceholder === true && text.includes('{}');
  const checkArithSub = (inner: string): boolean => textReaches(inner, cwd, reach, depth + 1, state.namerefs);
  const isUnquotedWord = (at: number, literal: string): boolean =>
    words[at] === literal && (rawWords === undefined || rawWords[at] === literal);
  const isUnquotedContinuationOrClosing = (at: number): boolean => {
    const w = words[at];
    return w !== undefined && COMPOUND_CONTINUATION_KEYWORDS.has(w) && (rawWords === undefined || rawWords[at] === w);
  };
  const enterCaseAfterIn = (inIdx: number): { readonly action: 'continue'; readonly nextIndex: number } | { readonly action: 'return'; readonly result: boolean } => {
    state.caseDepth += 1;
    let patIdx = -1;
    let closeAt = -1;
    let closedByEsac = -1;
    for (let pos = inIdx + 1; pos < words.length; pos += 1) {
      if (pos === inIdx + 1 && isUnquotedWord(pos, 'esac') && !isUnquotedWord(pos + 1, ')')) {
        closedByEsac = pos;
        break;
      }
      const source = rawWords?.[pos] ?? words[pos]!;
      const foundClose = findUnquotedCaseCloseParen(source);
      if (foundClose >= 0) {
        patIdx = pos;
        closeAt = foundClose;
        break;
      }
    }
    if (closedByEsac >= 0) {
      if (state.caseDepth > 0) state.caseDepth -= 1;
      return { action: 'continue', nextIndex: closedByEsac + 1 };
    }
    if (patIdx < 0) return { action: 'return', result: false };
    sawCasePattern = true;
    const source = rawWords?.[patIdx] ?? words[patIdx]!;
    const tailRaw = source.slice(closeAt + 1);
    if (tailRaw.length > 0) {
      const nextWords = [shellWord(tailRaw), ...words.slice(patIdx + 1)];
      const nextRawWords = rawWords !== undefined ? [tailRaw, ...rawWords.slice(patIdx + 1)] : undefined;
      return { action: 'return', result: commandReaches(nextWords, 0, cwd, reach, depth, inputArgs, nextRawWords, state) };
    }
    return { action: 'continue', nextIndex: patIdx + 1 };
  };
  // Assignments and launchers in front of the program, with their options.
  while (index < words.length) {
    if (state.pendingCaseIn) {
      state.pendingCaseIn = false;
      if (isUnquotedWord(index, 'in')) {
        const outcome = enterCaseAfterIn(index);
        if (outcome.action === 'return') return outcome.result;
        index = outcome.nextIndex;
        continue;
      }
    }
    const canMatchCasePattern = state.caseDepth > 0 && !sawCompoundKeyword && !sawCasePattern;
    if (
      canMatchCasePattern
      && isUnquotedWord(index, '(')
      && isUnquotedWord(index + 2, ')')
      && index + 3 < words.length
      && !isUnquotedContinuationOrClosing(index + 3)
    ) {
      sawCasePattern = true;
      index += 3;
      continue;
    }
    if (canMatchCasePattern && isUnquotedWord(index + 1, ')') && !isUnquotedContinuationOrClosing(index + 2)) {
      sawCasePattern = true;
      index += 2;
      continue;
    }
    const word = words[index]!;
    const rawAssignSource = rawWords?.[index] ?? word;
    const assignedPrefix = matchEnvAssignmentPrefix(rawAssignSource);
    const assignedName = assignedPrefix?.name;
    if (assignedName !== undefined) {
      // Clearing or setting the model's mark, or pointing PATH elsewhere, is reaching for the person's claim.
      if (PRODUCT_MARK.test(assignedName) || assignedName === 'PATH') return true;
      // A preloaded library, git's configuration from the environment: more code runs than the command names.
      if (RUNS_MORE_CODE.test(assignedName)) return true;
      if (subscriptWritesProtected(rawAssignSource.slice(0, assignedPrefix!.end), state.namerefs, checkArithSub)) {
        return true;
      }
      // Writing to a previously declared unbound nameref (`declare -n r; r=PATH; r=/tmp`) can bind it to a protected variable.
      if (state.namerefs.has(assignedName)) {
        const rhsRaw = rawAssignSource.slice(assignedPrefix!.end);
        const rhsVal = shellWord(rhsRaw);
        if (expandsAtRun(rhsRaw) || /[$`]/.test(rhsVal)) return true;
        const rhsTarget = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/.exec(rhsVal)?.[1];
        if (rhsTarget !== undefined && (rhsTarget === 'PATH' || RUNS_MORE_CODE.test(rhsTarget) || PRODUCT_MARK.test(rhsTarget))) {
          return true;
        }
      }
      // Assigning to a variable declared with `-i` (`declare -i x; x='PATH=0'`) evaluates the RHS in arithmetic context.
      if (state.integers.has(assignedName)) {
        const rhsRaw = rawAssignSource.slice(assignedPrefix!.end);
        const rhsVal = shellWord(rhsRaw);
        if (arithExprWritesProtected(rhsVal, state.namerefs, { checkSub: checkArithSub })) return true;
      }
      index += 1;
      continue;
    }
    if (
      isUnquotedWord(index, 'if')
      || isUnquotedWord(index, 'elif')
      || isUnquotedWord(index, 'then')
      || isUnquotedWord(index, 'else')
      || isUnquotedWord(index, 'do')
      || isUnquotedWord(index, 'while')
      || isUnquotedWord(index, 'until')
      || isUnquotedWord(index, '!')
      || isUnquotedWord(index, '{')
    ) {
      sawCompoundKeyword = true;
      index += 1;
      continue;
    }
    if (
      (
        isUnquotedWord(index, 'fi')
        || isUnquotedWord(index, 'done')
        || isUnquotedWord(index, 'esac')
        || isUnquotedWord(index, '}')
      )
      && !(
        isUnquotedWord(index, 'esac')
        && state.caseDepth > 0
        && !sawCompoundKeyword
        && !sawCasePattern
        && isUnquotedWord(index + 1, ')')
      )
    ) {
      if (isUnquotedWord(index, 'esac') && state.caseDepth > 0) {
        state.caseDepth -= 1;
      }
      index += 1;
      continue;
    }
    if (isUnquotedWord(index, 'for') || isUnquotedWord(index, 'select')) {
      const maybeArith = rawWords?.[index + 1] ?? words[index + 1];
      const isArithFor =
        isUnquotedWord(index, 'for')
        && maybeArith !== undefined
        && maybeArith.startsWith('((')
        && maybeArith.endsWith('))')
        && findArithmeticParenClose(maybeArith, 0) === maybeArith.length - 1;
      if (isArithFor && maybeArith !== undefined) {
        const arithInner = maybeArith.slice(2, -2);
        const scannedArith = scanShellSubstitutions(arithInner, true);
        if (scannedArith.unclosed) return true;
        for (const inner of scannedArith.substitutions) {
          if (textReaches(inner, cwd, reach, depth + 1, state.namerefs)) return true;
        }
        if (arithExprWritesProtected(arithInner, state.namerefs, { checkSub: checkArithSub })) return true;
      } else {
        const loopVar = words[index + 1];
        const rawLoopVar = rawWords?.[index + 1];
        if (loopVar !== undefined) {
          if (/[$`]/.test(loopVar) || (rawLoopVar !== undefined && expandsAtRun(rawLoopVar))) return true;
          const varName = extractDeclaredVarName(loopVar);
          if (varName !== undefined && (isProtectedEnvName(varName) || state.namerefs.has(varName))) return true;
        }
      }
      const bodyIdx = words.findIndex((_, pos) =>
        pos > index && (isUnquotedWord(pos, 'do') || (isArithFor && isUnquotedWord(pos, '{'))),
      );
      if (bodyIdx >= 0) {
        sawCompoundKeyword = true;
        index = bodyIdx + 1;
        continue;
      }
      return false;
    }
    if (isUnquotedWord(index, '[[')) {
      const closeIdx = words.findIndex((_, pos) => pos > index && isUnquotedWord(pos, ']]'));
      const endPos = closeIdx >= 0 ? closeIdx : words.length;
      const arithComparators = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge']);
      for (let pos = index + 1; pos < endPos; pos += 1) {
        const tok = words[pos]!;
        const rawTok = rawWords?.[pos] ?? tok;
        if (arithComparators.has(tok)) {
          const left = pos > index + 1 ? words[pos - 1] : undefined;
          const right = pos + 1 < endPos ? words[pos + 1] : undefined;
          if (left !== undefined && arithExprWritesProtected(left, state.namerefs, { checkSub: checkArithSub })) return true;
          if (right !== undefined && arithExprWritesProtected(right, state.namerefs, { checkSub: checkArithSub })) return true;
        }
        if (rawTok.includes('[') && subscriptWritesProtected(rawTok, state.namerefs, checkArithSub)) return true;
        if (tok.includes('[') && subscriptWritesProtected(tok, state.namerefs, checkArithSub)) return true;
      }
      if (closeIdx >= 0) {
        index = closeIdx + 1;
        continue;
      }
      return false;
    }
    if (isUnquotedWord(index, 'function')) {
      sawCompoundKeyword = true;
      index += 2;
      if (isUnquotedWord(index, '()')) {
        index += 1;
      } else if (isUnquotedWord(index, '(') && isUnquotedWord(index + 1, ')')) {
        index += 2;
      }
      continue;
    }
    if (isUnquotedWord(index, 'coproc')) {
      sawCompoundKeyword = true;
      index += 1;
      const maybeName = words[index];
      const rawMaybeName = rawWords?.[index];
      const afterName = words[index + 1];
      if (
        maybeName !== undefined
        && afterName !== undefined
        && isCoprocCompoundToken(afterName, rawWords?.[index + 1])
      ) {
        if (/[$`]/.test(maybeName) || (rawMaybeName !== undefined && expandsAtRun(rawMaybeName))) return true;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(maybeName)) {
          if (isProtectedEnvName(maybeName) || state.namerefs.has(maybeName)) return true;
          index += 1;
        }
      }
      continue;
    }
    if (isUnquotedWord(index, 'case')) {
      const inIdx = words.findIndex((_, pos) => pos > index + 1 && isUnquotedWord(pos, 'in'));
      if (inIdx < 0) {
        state.pendingCaseIn = true;
        return false;
      }
      const outcome = enterCaseAfterIn(inIdx);
      if (outcome.action === 'return') return outcome.result;
      index = outcome.nextIndex;
      continue;
    }
    // POSIX function header (`f () { ... }`, `f() { ... }`, `f ( ) ( ... )`).
    if (isUnquotedWord(index + 1, '()')) {
      sawCompoundKeyword = true;
      index += 2;
      continue;
    }
    if (isUnquotedWord(index + 1, '(') && isUnquotedWord(index + 2, ')')) {
      sawCompoundKeyword = true;
      index += 3;
      continue;
    }
    const rawWord = rawWords?.[index];
    const closeSource = rawWord ?? word;
    const closeParen = findUnquotedCaseCloseParen(closeSource);
    if (closeParen >= 0 && (rawWord !== undefined || (!word.includes('/') && !/[$`]/.test(word)))) {
      const isAttachedFuncHeader = closeParen > 0 && closeSource[closeParen - 1] === '(';
      const isStrayCloseParen = isUnquotedWord(index, ')');
      if (isAttachedFuncHeader || isStrayCloseParen || canMatchCasePattern) {
        if (isAttachedFuncHeader) sawCompoundKeyword = true;
        else if (canMatchCasePattern && !isStrayCloseParen) sawCasePattern = true;
        const tailRaw = closeSource.slice(closeParen + 1);
        if (tailRaw.length > 0) {
          const nextWords = [shellWord(tailRaw), ...words.slice(index + 1)];
          const nextRawWords = rawWords !== undefined ? [tailRaw, ...rawWords.slice(index + 1)] : undefined;
          return commandReaches(nextWords, 0, cwd, reach, depth, inputArgs, nextRawWords, state);
        }
        if (!(closeSource.startsWith('(') && index + 1 >= words.length)) {
          index += 1;
          continue;
        }
      }
    }
    if (LAUNCHERS.has(basename(word))) {
      const launcher = basename(word);
      consumedLauncher = true;
      if (launcher === 'env') {
        const envOtherForS = new Set(['C', 'u', 'a']);
        const envOtherForC = new Set(['S', 'u', 'a']);
        const envOtherForA = new Set(['S', 'C', 'u']);
        index += 1;
        while (index < words.length && words[index]!.startsWith('-')) {
          const opt = words[index]!;
          if (opt === '--') { index += 1; break; }
          if (opt === '-' || opt === '--ignore-environment' || opt === '--unset' || opt.startsWith('--unset=')) {
            return true;
          }
          let splitMatch: { readonly value: string | undefined; readonly step: number } | undefined;
          if (opt === '--split-string') {
            splitMatch = { value: words[index + 1], step: 2 };
          } else if (opt.startsWith('--split-string=')) {
            splitMatch = { value: opt.slice('--split-string='.length), step: 1 };
          } else {
            const shortS = matchShortValueFlag(opt, words[index + 1], 'S', envOtherForS);
            if (shortS !== undefined) {
              if (shortS.prefix.includes('i') || shortS.prefix.includes('u')) return true;
              splitMatch = { value: shortS.value, step: shortS.step };
            }
          }
          if (splitMatch !== undefined) {
            const splitString = splitMatch.value;
            if (splitString === undefined || splitString.trim() === '' || hasFindPlaceholder(splitString)) return true;
            const split = splitEnvSplitString(splitString);
            if (split.dynamic || split.unclosed) return true;
            const rawSplit = splitMatch.step === 2 ? rawWords?.[index + 1] : rawWords?.[index];
            const splitBuilt = rawSplit !== undefined && expandsAtRun(rawSplit);
            if (splitBuilt && split.words.some((w) => /[$`]/.test(w.text) && w.text.indexOf('=') > 0)) return true;
            const splitTexts = split.words.map((w) => w.text);
            if (splitTexts.some((w) => wordReaches(w, cwd, reach, 0, state.namerefs, checkArithSub))) return true;
            const expanded = [...splitTexts, ...words.slice(index + splitMatch.step)];
            return expanded.length > 0 && commandReaches(['env', ...expanded], 0, cwd, reach, depth + 1, inputArgs, undefined, state);
          }
          let chdirMatch: { readonly value: string | undefined; readonly step: number } | undefined;
          if (opt === '--chdir') {
            chdirMatch = { value: words[index + 1], step: 2 };
          } else if (opt.startsWith('--chdir=')) {
            chdirMatch = { value: opt.slice('--chdir='.length), step: 1 };
          } else {
            const shortC = matchShortValueFlag(opt, words[index + 1], 'C', envOtherForC);
            if (shortC !== undefined) {
              if (shortC.prefix.includes('i') || shortC.prefix.includes('u')) return true;
              chdirMatch = { value: shortC.value, step: shortC.step };
            }
          }
          if (chdirMatch !== undefined) {
            const nextCwd = applyWrapperChdir(chdirMatch.value, cwd, reach);
            if (nextCwd === null) return true;
            cwd = nextCwd;
            cwdChanged = true;
            index += chdirMatch.step;
            continue;
          }
          if (opt === '--argv0') {
            index += 2;
            continue;
          }
          if (opt.startsWith('--argv0=')) {
            index += 1;
            continue;
          }
          const shortA = matchShortValueFlag(opt, words[index + 1], 'a', envOtherForA);
          if (shortA !== undefined) {
            if (shortA.prefix.includes('i') || shortA.prefix.includes('u')) return true;
            index += shortA.step;
            continue;
          }
          if (!opt.startsWith('--')) {
            for (let pos = 1; pos < opt.length; pos += 1) {
              const ch = opt[pos]!;
              if (ch === 'i' || ch === 'u') return true;
              if (!/[A-Za-z]/.test(ch)) break;
            }
          }
          index += 1;
        }
        // GNU/POSIX `env` accepts any post-option `NAME=VALUE` operand (including non-identifier names
        // like `1=1`, `a-b=1`, or exported Bash functions `BASH_FUNC_x%%=...`).
        while (index < words.length) {
          const envWord = words[index]!;
          const eq = envWord.indexOf('=');
          if (eq <= 0) break;
          const envName = envWord.slice(0, eq);
          if (
            isProtectedEnvName(envName)
            || assignmentLhsIsDynamic(envWord, rawWords?.[index], eq)
          ) {
            return true;
          }
          index += 1;
        }
        continue;
      }
      if (launcher === 'flock') {
        const flockValueOpts = new Set(['-w', '--wait', '--timeout', '-E', '--conflict-exit-code', '--start', '--length']);
        index += 1;
        let skippedLock = false;
        let afterDoubleDash = false;
        while (index < words.length) {
          const opt = words[index]!;
          if (opt === '--command') {
            const inner = skippedLock ? words[index + 1] : (words[index + 2] ?? words[index + 1]);
            return inner === undefined || hasFindPlaceholder(inner) ? true : textReaches(inner, cwd, reach, depth + 1);
          }
          if (opt.startsWith('--command=')) {
            const inner = opt.slice('--command='.length);
            return hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1);
          }
          const shortC = matchShortValueFlag(opt, words[index + 1], 'c', flockValueOpts);
          if (shortC !== undefined) {
            if (!shortC.attached) {
              const inner = skippedLock ? words[index + 1] : (words[index + 2] ?? words[index + 1]);
              return inner === undefined || hasFindPlaceholder(inner) ? true : textReaches(inner, cwd, reach, depth + 1);
            }
            if (shortC.value !== undefined && (hasFindPlaceholder(shortC.value) || textReaches(shortC.value, cwd, reach, depth + 1))) return true;
            if (!skippedLock && words[index + 2] !== undefined) {
              return hasFindPlaceholder(words[index + 2]!) || textReaches(words[index + 2]!, cwd, reach, depth + 1);
            }
            return false;
          }
          if (afterDoubleDash) break;
          if (opt === '--') {
            index += 1;
            afterDoubleDash = true;
            if (!skippedLock && index < words.length) {
              skippedLock = true;
              index += 1;
              continue;
            }
            break;
          }
          if (opt.startsWith('-')) {
            if (consumesNextValueFlag(opt, flockValueOpts)) index += 1;
            index += 1;
            continue;
          }
          if (!skippedLock) {
            skippedLock = true;
            index += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (launcher === 'watch') {
        const watchValueOpts = new Set(['-n', '--interval', '-q', '--equexit', '-s', '--shotsdir']);
        index += 1;
        let execDirect = false;
        while (index < words.length && words[index]!.startsWith('-')) {
          const opt = words[index]!;
          if (opt === '--') { index += 1; break; }
          if (opt === '-x' || opt === '--exec' || hasShortBoolFlag(opt, 'x', watchValueOpts)) {
            execDirect = true;
          }
          if (consumesNextValueFlag(opt, watchValueOpts)) index += 1;
          index += 1;
        }
        if (index >= words.length) return inputArgs;
        if (execDirect) continue;
        const watchText = words.slice(index).join(' ');
        return hasFindPlaceholder(watchText) || textReaches(watchText, cwd, reach, depth + 1, undefined, inputArgs);
      }
      if (launcher === 'parallel') {
        index += 1;
        let sawDoubleDash = false;
        let replaceToken: string | undefined;
        while (index < words.length && words[index]!.startsWith('-')) {
          const opt = words[index]!;
          if (opt === '--') { sawDoubleDash = true; index += 1; break; }
          const parsedOpt = matchParallelOption(opt, words[index + 1]);
          if (parsedOpt !== undefined) {
            if (parsedOpt.kind === 'opaque') return true;
            if (parsedOpt.kind === 'replace') {
              const rawVal = parsedOpt.step === 2 ? rawWords?.[index + 1] : rawWords?.[index];
              if (rawVal !== undefined ? expandsAtRun(rawVal) : /[$`]/.test(parsedOpt.value)) {
                return true;
              }
              replaceToken = parsedOpt.value;
              index += parsedOpt.step;
              continue;
            }
            index += parsedOpt.step;
            continue;
          }
          index += 1;
        }
        if (words.slice(index).some((w) => w === '::::' || w === '::::+')) return true;
        const sepAt = words.findIndex((w, pos) => pos >= index && (w === ':::' || w === ':::+'));
        const cmdWords = sepAt >= 0 ? words.slice(index, sepAt) : words.slice(index);
        const expandedGroups = sepAt >= 0
          ? expandParallelInputGroups(words.slice(sepAt), (w) => (w === ':::' || w === ':::+') ? w : undefined)
          : undefined;
        if (cmdWords.length === 0) {
          // Commands supplied as inputs after ::: / :::+ (e.g. `parallel ::: "goodvibes do"`).
          if (sepAt >= 0) {
            if (expandedGroups === undefined) return true;
            return expandedGroups.combinations.some((combo) => textReaches(combo.join(' '), cwd, reach, depth + 1));
          }
          return true;
        }
        if (cmdWords.every((w) => w.trim() === '')) return true;
        const joinedRawWords = rawWordsOf(cmdWords.join(' '));
        const headRawWord = joinedRawWords.find((w) => !isEnvAssignmentToken(w));
        const headWord = headRawWord !== undefined ? shellWord(headRawWord) : undefined;
        if (
          cmdWords.some((w) => /\{[^}]*\}/.test(w) || (replaceToken !== undefined && replaceToken.length > 0 && w.includes(replaceToken)))
          || (headWord !== undefined && (/\{[^}]*\}/.test(headWord) || (replaceToken !== undefined && replaceToken.length > 0 && headWord.includes(replaceToken))))
        ) {
          return true;
        }
        if (sawDoubleDash && sepAt < 0 && cmdWords.some((w) => textReaches(w, cwd, reach, depth + 1))) {
          return true;
        }
        const cmdPrefix = cmdWords.join(' ');
        if (textReaches(cmdPrefix, cwd, reach, depth + 1, undefined, sepAt < 0)) return true;
        if (sepAt >= 0) {
          if (expandedGroups === undefined) return true;
          for (const combo of expandedGroups.combinations) {
            if (textReaches(`${cmdPrefix} ${combo.join(' ')}`, cwd, reach, depth + 1)) return true;
          }
          for (const group of expandedGroups.groups) {
            for (const arg of group) {
              if (textReaches(arg, cwd, reach, depth + 1)) return true;
            }
          }
        }
        return false;
      }
      index += 1;
      const launcherValueFlags = LAUNCHER_VALUE_FLAGS.get(launcher);
      let timeoutSkippedDuration = false;
      let chrtSkippedPriority = false;
      let tasksetHasCpuList = false;
      let tasksetSkippedMask = false;
      let sudoShellMode = false;
      const tasksetMaskMatches = (word: string): boolean =>
        tasksetHasCpuList ? /^[0-9,:-]+$/.test(word) : /^(?:0x)?[0-9a-fA-F]+$/.test(word);
      // A launcher's options, and the duration, priority or CPU mask some take.
      while (index < words.length) {
        const opt = words[index]!;
        if (opt === '--') {
          index += 1;
          if (launcher === 'timeout' && !timeoutSkippedDuration && index < words.length) {
            timeoutSkippedDuration = true;
            index += 1;
          } else if (launcher === 'taskset' && !tasksetSkippedMask && index < words.length && tasksetMaskMatches(words[index]!)) {
            tasksetSkippedMask = true;
            index += 1;
          } else if (launcher === 'chrt' && !chrtSkippedPriority && index < words.length && /^\d+$/.test(words[index]!)) {
            chrtSkippedPriority = true;
            index += 1;
          }
          break;
        }
        if (launcher === 'exec' && hasShortBoolFlag(opt, 'c', new Set(['a']))) {
          // `exec -c` (and bundled `-lc`, `-cl`, `-ca foo`) clears the environment, stripping GOODVIBES_COMMAND_FROM_MODEL.
          return true;
        }
        if (launcher === 'taskset') {
          if (opt === '--cpu-list' || hasShortBoolFlag(opt, 'c', new Set())) {
            tasksetHasCpuList = true;
            index += 1;
            continue;
          }
          if (!opt.startsWith('-') && !tasksetSkippedMask && tasksetMaskMatches(opt)) {
            tasksetSkippedMask = true;
            index += 1;
            continue;
          }
        }
        if (launcher === 'sudo') {
          if (
            opt === '-s'
            || opt === '--shell'
            || opt === '-i'
            || opt === '--login'
            || (launcherValueFlags !== undefined && (hasShortBoolFlag(opt, 's', launcherValueFlags) || hasShortBoolFlag(opt, 'i', launcherValueFlags)))
          ) {
            sudoShellMode = true;
          }
          let chdirMatch: { readonly value: string | undefined; readonly step: number } | undefined;
          if (opt === '--chdir') {
            chdirMatch = { value: words[index + 1], step: 2 };
          } else if (opt.startsWith('--chdir=')) {
            chdirMatch = { value: opt.slice('--chdir='.length), step: 1 };
          } else if (launcherValueFlags) {
            const shortD = matchShortValueFlag(opt, words[index + 1], 'D', launcherValueFlags);
            if (shortD !== undefined) {
              chdirMatch = { value: shortD.value, step: shortD.step };
            }
          }
          if (chdirMatch !== undefined) {
            const nextCwd = applyWrapperChdir(chdirMatch.value, cwd, reach);
            if (nextCwd === null) return true;
            cwd = nextCwd;
            cwdChanged = true;
            index += chdirMatch.step;
            continue;
          }
        }
        if (opt.startsWith('-')) {
          if (launcherValueFlags && consumesNextValueFlag(opt, launcherValueFlags)) index += 1;
          index += 1;
          continue;
        }
        if (launcher === 'timeout' && !timeoutSkippedDuration) {
          timeoutSkippedDuration = true;
          index += 1;
          continue;
        }
        if (launcher === 'chrt' && !chrtSkippedPriority && /^\d+$/.test(opt)) {
          chrtSkippedPriority = true;
          index += 1;
          continue;
        }
        break;
      }
      if (launcher === 'sudo' && sudoShellMode) {
        if (index >= words.length) return true;
        if (cwdChanged && words.slice(index).some((w) => wordReaches(w, cwd, reach, 0, state.namerefs, checkArithSub))) return true;
        const joined = words.slice(index).join(' ');
        return hasFindPlaceholder(joined) || textReaches(joined, cwd, reach, depth + 1, undefined, inputArgs);
      }
      continue;
    }
    break;
  }
  if (cwdChanged && words.slice(index).some((word) => wordReaches(word, cwd, reach, 0, state.namerefs, checkArithSub))) return true;
  if (index >= words.length) return inputArgs && consumedLauncher;
  const first = words[index]!;
  // A variable or substitution where the program is named: what runs is not known here.
  if (/[$`]/.test(first) || first === '{}' || hasFindPlaceholder(first) || first.startsWith('(')) return true;
  if (first === 'unset') {
    let afterOpts = false;
    for (let argAt = index + 1; argAt < words.length; argAt += 1) {
      const word = words[argAt]!;
      const rawArg = rawWords?.[argAt];
      if (!afterOpts && word === '--') {
        afterOpts = true;
        continue;
      }
      if (!afterOpts && /^-[vfn]+$/.test(word)) {
        continue;
      }
      afterOpts = true;
      if (rawArg !== undefined ? expandsAtRun(rawArg) : /[$`]/.test(word)) return true;
      if (subscriptWritesProtected(rawArg ?? word, state.namerefs, checkArithSub)) return true;
      const targetName = extractDeclaredVarName(word);
      if (
        PRODUCT_MARK.test(word)
        || state.namerefs.has(word)
        || (targetName !== undefined && (PRODUCT_MARK.test(targetName) || state.namerefs.has(targetName)))
      ) {
        return true;
      }
    }
  }
  if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(first)) {
    let isNameref = false;
    let isInteger = false;
    let afterOpts = false;
    for (let argAt = index + 1; argAt < words.length; argAt += 1) {
      const word = words[argAt]!;
      const rawArg = rawWords?.[argAt];
      if (!afterOpts && word === '--') {
        afterOpts = true;
        continue;
      }
      if (!afterOpts && (word.startsWith('-') || word.startsWith('+'))) {
        if (rawArg !== undefined ? expandsAtRun(rawArg) : /[$`]/.test(word)) return true;
        if ((first === 'declare' || first === 'typeset' || first === 'local') && /^-[a-zA-Z]*n/.test(word)) {
          isNameref = true;
        }
        if ((first === 'declare' || first === 'typeset' || first === 'local') && /^-[a-zA-Z]*i/.test(word)) {
          isInteger = true;
        }
        continue;
      }
      afterOpts = true;
      const assigned = (rawArg !== undefined ? matchEnvAssignmentPrefix(rawArg) : undefined) ?? matchEnvAssignmentPrefix(word);
      const named = assigned?.name ?? extractDeclaredVarName(word);
      if (named === undefined && assignmentLhsIsDynamic(word, rawArg, word.indexOf('='))) return true;
      if (named !== undefined && isProtectedEnvName(named)) return true;
      const lhsForSubscript = assigned !== undefined
        ? (rawArg !== undefined && matchEnvAssignmentPrefix(rawArg) !== undefined ? rawArg : word).slice(0, assigned.end)
        : (rawArg ?? word);
      if (subscriptWritesProtected(lhsForSubscript, state.namerefs, checkArithSub)) return true;
      if (isInteger && named !== undefined) {
        state.integers.add(named);
      }
      if (isNameref) {
        if (assigned !== undefined) {
          const source = rawArg !== undefined && matchEnvAssignmentPrefix(rawArg) !== undefined ? rawArg : word;
          const rhsRaw = source.slice(assigned.end);
          const rhs = source === rawArg ? shellWord(rhsRaw) : rhsRaw;
          if ((source === rawArg && expandsAtRun(rhsRaw)) || /[$`]/.test(rhs)) return true;
          const rhsName = extractDeclaredVarName(rhs);
          if (rhsName !== undefined && isProtectedEnvName(rhsName)) return true;
          if (rhs === '' && named !== undefined) state.namerefs.add(named);
        } else {
          if (named === undefined || /[$`]/.test(word) || (rawArg !== undefined && expandsAtRun(rawArg))) return true;
          state.namerefs.add(named);
        }
      } else if (named !== undefined && state.namerefs.has(named) && assigned !== undefined) {
        const source = rawArg !== undefined && matchEnvAssignmentPrefix(rawArg) !== undefined ? rawArg : word;
        const rhsRaw = source.slice(assigned.end);
        const rhs = source === rawArg ? shellWord(rhsRaw) : rhsRaw;
        if ((source === rawArg && expandsAtRun(rhsRaw)) || /[$`]/.test(rhs)) return true;
        const rhsName = extractDeclaredVarName(rhs);
        if (rhsName !== undefined && isProtectedEnvName(rhsName)) return true;
      }
      if ((isInteger || (named !== undefined && state.integers.has(named))) && assigned !== undefined) {
        const source = rawArg !== undefined && matchEnvAssignmentPrefix(rawArg) !== undefined ? rawArg : word;
        const rhsRaw = source.slice(assigned.end);
        const rhs = source === rawArg ? shellWord(rhsRaw) : rhsRaw;
        if (arithExprWritesProtected(rhs, state.namerefs, { checkSub: checkArithSub })) return true;
      }
    }
  }
  if (first === 'let') {
    for (let at = index + 1; at < words.length; at += 1) {
      const expr = words[at]!;
      const rawExpr = rawWords?.[at];
      if (rawExpr !== undefined && expandsAtRun(rawExpr)) return true;
      if (arithExprWritesProtected(expr, state.namerefs, { failOnDynamic: true, checkSub: checkArithSub })) return true;
    }
  }
  if (first === 'printf') {
    for (let at = index + 1; at < words.length; at += 1) {
      const opt = words[at]!;
      if (opt === '--') break;
      if (!opt.startsWith('-') || opt === '-') break;
      const shortV = matchShortValueFlag(opt, words[at + 1], 'v', new Set());
      if (shortV !== undefined) {
        const target = shortV.value;
        if (target !== undefined) {
          if (/[$`]/.test(target)) return true;
          if (subscriptWritesProtected(target, state.namerefs, checkArithSub)) return true;
          const targetName = extractDeclaredVarName(target);
          if (targetName !== undefined && (isProtectedEnvName(targetName) || state.namerefs.has(targetName))) return true;
        }
        if (!shortV.attached) at += 1;
      }
    }
  }
  if (first === 'read') {
    const readValueFlags = new Set(['-d', '-i', '-n', '-N', '-p', '-t', '-u']);
    const readOtherForA = new Set(['-d', '-i', '-n', '-N', '-p', '-t', '-u']);
    let at = index + 1;
    while (at < words.length) {
      const opt = words[at]!;
      if (opt === '--') {
        at += 1;
        break;
      }
      if (!opt.startsWith('-') || opt === '-') break;
      const shortA = matchShortValueFlag(opt, words[at + 1], 'a', readOtherForA);
      if (shortA !== undefined) {
        const target = shortA.value;
        if (target !== undefined) {
          if (/[$`]/.test(target)) return true;
          if (subscriptWritesProtected(target, state.namerefs, checkArithSub)) return true;
          const targetName = extractDeclaredVarName(target);
          if (targetName !== undefined && (isProtectedEnvName(targetName) || state.namerefs.has(targetName))) return true;
        }
        at += shortA.step;
        continue;
      }
      if (consumesNextValueFlag(opt, readValueFlags)) {
        at += 2;
        continue;
      }
      at += 1;
    }
    for (; at < words.length; at += 1) {
      const varWord = words[at]!;
      if (/[$`]/.test(varWord)) return true;
      if (subscriptWritesProtected(rawWords?.[at] ?? varWord, state.namerefs, checkArithSub)) return true;
      const varName = extractDeclaredVarName(varWord);
      if (varName !== undefined && (isProtectedEnvName(varName) || state.namerefs.has(varName))) return true;
    }
  }
  if (first === 'mapfile' || first === 'readarray') {
    const mapfileValueFlags = new Set(['-d', '-n', '-O', '-s', '-u', '-C', '-c']);
    const mapfileOtherForC = new Set(['-d', '-n', '-O', '-s', '-u', '-c']);
    let at = index + 1;
    while (at < words.length) {
      const opt = words[at]!;
      if (opt === '--') {
        at += 1;
        break;
      }
      if (!opt.startsWith('-') || opt === '-') break;
      const shortC = matchShortValueFlag(opt, words[at + 1], 'C', mapfileOtherForC);
      if (shortC !== undefined) {
        if (shortC.value === undefined || hasFindPlaceholder(shortC.value) || textReaches(shortC.value, cwd, reach, depth + 1, state.namerefs)) return true;
        at += shortC.step;
        continue;
      }
      if (consumesNextValueFlag(opt, mapfileValueFlags)) {
        at += 2;
        continue;
      }
      at += 1;
    }
    for (; at < words.length; at += 1) {
      const varWord = words[at]!;
      if (/[$`]/.test(varWord)) return true;
      if (subscriptWritesProtected(rawWords?.[at] ?? varWord, state.namerefs, checkArithSub)) return true;
      const varName = extractDeclaredVarName(varWord);
      if (varName !== undefined && (isProtectedEnvName(varName) || state.namerefs.has(varName))) return true;
    }
  }
  if (first === 'getopts') {
    let at = index + 1;
    if (words[at] === '--') at += 1;
    const targetWord = words[at + 1];
    const rawTargetWord = rawWords?.[at + 1];
    if (targetWord !== undefined) {
      if (/[$`]/.test(targetWord) || (rawTargetWord !== undefined && expandsAtRun(rawTargetWord))) return true;
      if (subscriptWritesProtected(rawTargetWord ?? targetWord, state.namerefs, checkArithSub)) return true;
      const targetName = extractDeclaredVarName(targetWord);
      if (targetName !== undefined && (isProtectedEnvName(targetName) || state.namerefs.has(targetName))) return true;
    }
  }
  if (first === 'trap') {
    let optAt = index + 1;
    let queryOnly = false;
    while (optAt < words.length) {
      const opt = words[optAt]!;
      const rawOpt = rawWords?.[optAt];
      const dynamicOpt = rawOpt !== undefined ? expandsAtRun(rawOpt) : /[$`]/.test(opt);
      if (dynamicOpt) break;
      if (opt === '--') {
        optAt += 1;
        break;
      }
      if (opt === '-l' || opt === '-p' || /^-[lp]+$/.test(opt)) {
        queryOnly = true;
        optAt += 1;
        continue;
      }
      break;
    }
    if (queryOnly) return false;
    const trapOperands = words.slice(optAt);
    if (trapOperands.length === 0) return false;
    const action = trapOperands[0]!;
    const rawAction = rawWords?.[optAt];
    const dynamicAction = rawAction !== undefined ? expandsAtRun(rawAction) : /[$`]/.test(action);
    if (trapOperands.length === 1) {
      return dynamicAction || hasFindPlaceholder(action);
    }
    if (dynamicAction || hasFindPlaceholder(action)) return true;
    if (action === '-' || action === '' || /^\d+$/.test(action)) return false;
    return textReaches(action, cwd, reach, depth + 1);
  }
  if (first === 'cd' || first === 'pushd') return false;
  if (first === 'alias') {
    let afterOptions = false;
    for (let at = index + 1; at < words.length; at += 1) {
      const arg = words[at]!;
      const rawArg = rawWords?.[at];
      if (!afterOptions) {
        if (arg === '--') {
          afterOptions = true;
          continue;
        }
        if (arg === '-p' || /^-[p]+$/.test(arg)) {
          continue;
        }
      }
      afterOptions = true;
      const dynamicArg = rawArg !== undefined ? expandsAtRun(rawArg) : /[$`]/.test(arg);
      if (dynamicArg || hasFindPlaceholder(arg)) return true;
      const eq = arg.indexOf('=');
      if (eq > 0 && textReaches(arg.slice(eq + 1), cwd, reach, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  const { name, path } = programName(first, cwd, reach);
  if (PRODUCT_PROGRAMS.has(name)) {
    const next = words.slice(index + 1).find((word) => word.length > 0);
    return next === undefined ? true : !READ_ONLY_WORDS.has(next);
  }
  if (SCHEDULERS.has(name)) return true;
  const rest = words.slice(index + 1);
  // A terminal the model can type into later (the person's own multiplexer server among them): what it types there is
  // not a command this gate sees.
  if (TERMINAL_DRIVERS.has(name)) return true;
  if (REMOTE_SHELLS.has(name)) {
    return remoteShellReaches(name, rest, reach);
  }
  if (CONTAINERS.has(name)) {
    const containerOtherForV = new Set(['a', 'c', 'e', 'h', 'l', 'm', 'p', 'u', 'w']);
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      let volume: string | undefined;
      if (word === '--volume') {
        volume = rest[++at];
      } else if (/^--volume=/.test(word)) {
        volume = word.slice('--volume='.length);
      } else {
        const shortV = matchShortValueFlag(word, rest[at + 1], 'v', containerOtherForV);
        if (shortV !== undefined) {
          volume = shortV.value;
          if (!shortV.attached) at += 1;
        }
      }
      if (volume !== undefined && mountExposes(volume.split(':')[0] ?? '', cwd, reach)) return true;
      const mount = word === '--mount' ? rest[++at] : /^--mount=/.test(word) ? word.slice('--mount='.length) : undefined;
      if (mount !== undefined) {
        const sources = parseContainerMountSources(mount);
        if (sources === null || sources.some((source) => mountExposes(source, cwd, reach))) return true;
      }
    }
  }
  if (name === 'git' && gitRunsConfigured(rest)) return true;
  if (RECURSIVE_READERS.has(name) && recursiveReadCrosses(name, rest, cwd, reach)) return true;
  // With no sandbox: a make file named by the call, and a compiler that runs what it builds.
  if (unsandboxed(reach)) {
    if (['make', 'gmake', 'bmake'].includes(name) && rest.some((word) => word === '-f' || word === '--file' || word === '--makefile' || /^-f./.test(word) || /^--(?:make)?file=/.test(word))) return true;
    if ((name === 'go' || name === 'cargo') && rest.includes('run')) return true;
  }
  if (name === 'source' || name === '.') {
    const firstArg = words[index + 1];
    const file = firstArg === '--' ? words[index + 2] : firstArg;
    const at = file === undefined ? undefined : expandedPaths(file, cwd, reach.probe)[0];
    return at === undefined ? true : scriptReaches(at, true, cwd, reach, depth);
  }
  if (name === 'xargs') {
    const xargsValueOpts = new Set(['-I', '-n', '-P', '-d', '-E', '-L', '-s', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var']);
    let at = index + 1;
    let replace: string | undefined;
    while (at < words.length && words[at]!.startsWith('-') && words[at] !== '-') {
      const opt = words[at]!;
      if (opt === '--') { at += 1; break; }
      if (opt === '-I') {
        replace = words[at + 1];
        at += 2;
        continue;
      }
      if (opt === '--replace') {
        replace = '{}';
        at += 1;
        continue;
      }
      if (opt.startsWith('--replace=')) {
        replace = opt.slice('--replace='.length) || '{}';
        at += 1;
        continue;
      }
      const shortFlag = parseXargsShortFlag(opt, words[at + 1]);
      if (shortFlag !== undefined) {
        if (shortFlag.replaceToken !== undefined) {
          replace = shortFlag.replaceToken;
        }
        at += shortFlag.step;
        continue;
      }
      if (consumesNextValueFlag(opt, xargsValueOpts)) at += 1;
      at += 1;
    }
    if (at >= words.length) return inputArgs;
    if (replace !== undefined && replace.length > 0 && words.slice(at).some((word) => word.includes(replace!))) return true;
    return commandReaches(words, at, cwd, reach, depth + 1, true, rawWords, state);
  }
  if (name === 'find') {
    for (let at = index + 1; at < words.length; at += 1) {
      const cur = words[at]!;
      if (cur === '-fprintf') {
        at += 2;
        continue;
      }
      if (isFindSingleValuePredicate(cur)) {
        at += 1;
        continue;
      }
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(cur)) continue;
      const end = words.findIndex(
        (word, position) => position > at && (
          word === ';'
          || (word === '+' && position > at + 1 && words[position - 1] === '{}')
        ),
      );
      const run = words.slice(at + 1, end < 0 ? undefined : end);
      const runRaw = rawWords !== undefined ? rawWords.slice(at + 1, end < 0 ? undefined : end) : undefined;
      const findState: SegmentWalkState = {
        caseDepth: 0,
        pendingCaseIn: false,
        namerefs: new Set(state.namerefs),
        integers: new Set(state.integers),
        findPlaceholder: true,
      };
      if (run.length === 0 || commandReaches(run, 0, cwd, reach, depth + 1, true, runRaw, findState)) return true;
      if (end >= 0) at = end;
      else break;
    }
  }
  if (name === 'script') {
    const scriptValueOpts = new Set(['-T', '--log-timing', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-E', '--echo', '-m', '--logging-format', '-o', '--output-limit']);
    for (let at = index + 1; at < words.length; at += 1) {
      const option = words[at]!;
      if (option === '--') break;
      if (option === '--command') {
        const inner = words[at + 1];
        return inner === undefined || hasFindPlaceholder(inner) ? true : textReaches(inner, cwd, reach, depth + 1);
      }
      if (option.startsWith('--command=')) {
        const inner = option.slice('--command='.length);
        return hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1);
      }
      const shortC = matchShortValueFlag(option, words[at + 1], 'c', scriptValueOpts);
      if (shortC !== undefined) {
        return shortC.value === undefined || hasFindPlaceholder(shortC.value) ? true : textReaches(shortC.value, cwd, reach, depth + 1);
      }
      if (consumesNextValueFlag(option, scriptValueOpts)) at += 1;
    }
    // A shell of its own, with a terminal: what is typed into it is not known here.
    return true;
  }
  if (SHELLS.has(name)) {
    let at = index + 1;
    if (name === 'busybox') {
      const applet = words[index + 1];
      if (applet === undefined) return inputArgs;
      if (applet !== 'sh' && applet !== 'ash') {
        return commandReaches(words, index + 1, cwd, reach, depth + 1, inputArgs, rawWords, state);
      }
      at += 1;
    }
    const checkInitFile = (fileWord: string | undefined): boolean => {
      if (fileWord === undefined || fileWord === '' || hasFindPlaceholder(fileWord)) return true;
      const rcFile = expandedPaths(fileWord, cwd, reach.probe)[0];
      return rcFile === undefined ? true : scriptReaches(rcFile, true, cwd, reach, depth);
    };
    let commandString = false;
    let fishRanCommand = false;
    let stdin = false;
    while (at < words.length) {
      const option = words[at]!;
      if (option === '--' || option === '-') {
        if (option === '-') stdin = true;
        at += 1;
        break;
      }
      if (option === '--rcfile' || option === '--init-file') {
        if (checkInitFile(words[at + 1])) return true;
        at += 2;
        continue;
      }
      if (option.startsWith('--rcfile=') || option.startsWith('--init-file=')) {
        const eq = option.indexOf('=');
        if (checkInitFile(option.slice(eq + 1))) return true;
        at += 1;
        continue;
      }
      if (name === 'fish') {
        if (option === '--init-command') {
          const inner = words[at + 1];
          if (inner === undefined || hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1)) return true;
          at += 2;
          continue;
        }
        if (option.startsWith('--init-command=')) {
          const inner = option.slice('--init-command='.length);
          if (hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1)) return true;
          at += 1;
          continue;
        }
        if (option === '--command') {
          fishRanCommand = true;
          const inner = words[at + 1];
          if (inner === undefined || hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1)) return true;
          at += 2;
          continue;
        }
        if (option.startsWith('--command=')) {
          fishRanCommand = true;
          const inner = option.slice('--command='.length);
          if (hasFindPlaceholder(inner) || textReaches(inner, cwd, reach, depth + 1)) return true;
          at += 1;
          continue;
        }
        const shortInit = matchShortValueFlag(option, words[at + 1], 'C', new Set(['c']));
        if (shortInit !== undefined) {
          if (shortInit.value === undefined || hasFindPlaceholder(shortInit.value) || textReaches(shortInit.value, cwd, reach, depth + 1)) return true;
          at += shortInit.step;
          continue;
        }
        const shortCmd = matchShortValueFlag(option, words[at + 1], 'c', new Set(['C']));
        if (shortCmd !== undefined) {
          fishRanCommand = true;
          if (shortCmd.value === undefined || hasFindPlaceholder(shortCmd.value) || textReaches(shortCmd.value, cwd, reach, depth + 1)) return true;
          at += shortCmd.step;
          continue;
        }
      }
      if (option.startsWith('--')) {
        at += 1;
        continue;
      }
      if (/^[-+][A-Za-z]+$/.test(option)) {
        if (option.startsWith('-') && option.includes('c')) commandString = true;
        if (option.startsWith('-') && option.includes('s')) stdin = true;
        at += 1 + (option.match(/[oO]/g)?.length ?? 0);
        continue;
      }
      if (option.startsWith('-') || option.startsWith('+')) {
        at += 1;
        continue;
      }
      break;
    }
    const operand = words[at];
    if (commandString) {
      return operand === undefined || hasFindPlaceholder(operand) ? true : textReaches(operand, cwd, reach, depth + 1);
    }
    if (fishRanCommand && !stdin) return false;
    if (stdin || operand === undefined) {
      // A shell reading its script from standard input.
      return true;
    }
    const file = expandedPaths(operand, cwd, reach.probe)[0];
    return file === undefined ? true : scriptReaches(file, true, cwd, reach, depth);
  }
  if (AWKS.has(name)) {
    const programFiles: string[] = [];
    const sourceSnippets: string[] = [];
    const awkValueFlags = new Set(['-F', '-v', '--field-separator', '--assign']);
    const awkShortOther = new Set(['F', 'v', 'f', 'E', 'e', 'i', 'l']);
    let positionalAt = rest.length;
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (word === '--') {
        positionalAt = at + 1;
        break;
      }
      if (!word.startsWith('-') || word === '-') {
        positionalAt = at;
        break;
      }
      if (word === '--load' || word.startsWith('--load=')) {
        return true;
      }
      if (word === '--file' || word === '--exec' || word === '--include') {
        const val = rest[at + 1];
        if (val === undefined) return true;
        programFiles.push(val);
        at += 1;
        continue;
      }
      if (word.startsWith('--file=') || word.startsWith('--exec=') || word.startsWith('--include=')) {
        programFiles.push(word.slice(word.indexOf('=') + 1));
        continue;
      }
      if (word === '--source') {
        const val = rest[at + 1];
        if (val === undefined) return true;
        sourceSnippets.push(val);
        at += 1;
        continue;
      }
      if (word.startsWith('--source=')) {
        sourceSnippets.push(word.slice('--source='.length));
        continue;
      }
      const otherWithout = (ch: string): ReadonlySet<string> => new Set([...awkShortOther].filter((x) => x !== ch));
      const shortL = matchShortValueFlag(word, rest[at + 1], 'l', otherWithout('l'));
      if (shortL !== undefined) return true;
      const shortF = matchShortValueFlag(word, rest[at + 1], 'f', otherWithout('f'))
        ?? matchShortValueFlag(word, rest[at + 1], 'E', otherWithout('E'))
        ?? matchShortValueFlag(word, rest[at + 1], 'i', otherWithout('i'));
      if (shortF !== undefined) {
        if (shortF.value === undefined) return true;
        programFiles.push(shortF.value);
        if (!shortF.attached) at += 1;
        continue;
      }
      const shortE = matchShortValueFlag(word, rest[at + 1], 'e', otherWithout('e'));
      if (shortE !== undefined) {
        if (shortE.value === undefined) return true;
        sourceSnippets.push(shortE.value);
        if (!shortE.attached) at += 1;
        continue;
      }
      if (consumesNextValueFlag(word, awkValueFlags)) {
        at += 1;
      }
    }
    for (const fileWord of programFiles) {
      const file = expandedPaths(fileWord, cwd, reach.probe)[0];
      if (reach.probe.readText === undefined) continue;
      const rawText = file === undefined ? undefined : reach.probe.readText(file);
      if (rawText === undefined) return true;
      const text = rawText.includes('\u0000') ? rawText.replace(/\u0000/g, '') : rawText;
      if (codeReaches(text, reach) || (unsandboxed(reach) && awkCodeReaches(text))) return true;
    }
    for (const snippet of sourceSnippets) {
      if (mentionsProduct(snippet, reach) || (unsandboxed(reach) && awkCodeReaches(snippet))) return true;
    }
    if (programFiles.length > 0 || sourceSnippets.length > 0) return false;
    const code = rest[positionalAt] ?? '';
    return mentionsProduct(code, reach) || (unsandboxed(reach) && awkCodeReaches(code));
  }
  if (name === 'bunx') {
    return bunXReaches(rest, cwd, reach, depth, inputArgs, state);
  }
  if (INTERPRETERS.has(name) || /^python\d+(?:\.\d+)?$/.test(name) || /^ruby\d/.test(name) || /^perl\d/.test(name)) {
    const isInlineOrPreloadFlag = (word: string): boolean =>
      ['-c', '-e', '-r', '-p', '--eval', '--print', '-', '--require', '--import', '--loader', '--experimental-loader', '--preload'].includes(word)
      || /^-[A-Za-z]*[cerp]/.test(word)
      || (name === 'php' && /^-[A-Za-z]*[BREF]/.test(word))
      || ((name === 'perl' || /^perl\d/.test(name)) && /^-[A-Za-z]*E/.test(word))
      || ((name === 'lua' || name === 'luajit') && /^-[A-Za-z]*l/.test(word))
      || /^--(?:eval|print|require|import|loader|experimental-loader|preload)=/.test(word);
    const isModuleFlag = (word: string): boolean =>
      word === '-m' || /^-m./.test(word) || /^-M/.test(word);
    const isBunOrDeno = name === 'bun' || name === 'deno';
    const isPython = name === 'python' || name === 'python2' || name === 'python3' || name === 'pypy' || name === 'pypy3' || /^python\d+(?:\.\d+)?$/.test(name);
    const isPerl = name === 'perl' || /^perl\d/.test(name);
    const isRuby = name === 'ruby' || /^ruby\d/.test(name);
    const isNode = name === 'node' || name === 'nodejs';
    const leadingValueFlags: ReadonlySet<string> = isBunOrDeno
      ? BUN_DENO_VALUE_FLAGS
      : isPython
        ? PYTHON_VALUE_FLAGS
        : isPerl
          ? PERL_VALUE_FLAGS
          : isRuby
            ? RUBY_VALUE_FLAGS
            : isNode
              ? NODE_VALUE_FLAGS
              : EMPTY_FLAG_SET;
    const leadingBoolFlags: ReadonlySet<string> = isBunOrDeno
      ? BUN_DENO_BOOL_FLAGS
      : isPython
        ? PYTHON_BOOL_FLAGS
        : isPerl
          ? PERL_BOOL_FLAGS
          : isRuby
            ? RUBY_BOOL_FLAGS
            : INTERPRETER_SHARED_BOOL_FLAGS;
    // Scan only the interpreter's leading option prefix (before `--` or the first positional subcommand/script operand)
    // so arguments passed to a script or subcommand (`bun run ls -rf`, `bun test -e foo`, `node script.js -r1`) do not
    // falsely trigger inline/preload flags. An unrecognized option without `=` before the script operand fails closed
    // because we cannot tell whether it consumes the next token as its option-argument.
    const leadingOptions: string[] = [];
    let firstPositionalIndex = rest.length;
    let hasUnrecognizedOption = false;
    let interpreterCwd = cwd;
    for (let at = 0; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (word === '--') {
        firstPositionalIndex = at + 1;
        break;
      }
      if (word === '-') {
        leadingOptions.push(word);
        firstPositionalIndex = at;
        break;
      }
      if (!word.startsWith('-')) {
        firstPositionalIndex = at;
        break;
      }
      if (isRuby) {
        const rubyChdir = matchShortValueFlag(word, rest[at + 1], 'C', new Set(['I']));
        if (
          rubyChdir !== undefined
          && (rubyChdir.prefix.length === 0 || [...rubyChdir.prefix].every((ch) => RUBY_BOOL_FLAGS.has(`-${ch}`)))
        ) {
          const nextCwd = applyWrapperChdir(rubyChdir.value, interpreterCwd, reach);
          if (nextCwd === null) return true;
          interpreterCwd = nextCwd;
          if (!rubyChdir.attached) at += 1;
          continue;
        }
      }
      leadingOptions.push(word);
      if (isInlineOrPreloadFlag(word)) return true;
      if (isModuleFlag(word)) {
        if (word === '-m') at += 1;
        continue;
      }
      if (consumesNextValueFlag(word, leadingValueFlags)) {
        at += 1;
        continue;
      }
      if (word.includes('=') || leadingBoolFlags.has(word)) {
        continue;
      }
      hasUnrecognizedOption = true;
    }
    // Inline code, or code read from standard input: what it runs is not known here.
    if (leadingOptions.some(isInlineOrPreloadFlag)) return true;
    // A module run by name (`python -m pytest`): what it runs is not read here; with no sandbox around it, it counts.
    if (leadingOptions.some(isModuleFlag)) return unsandboxed(reach);
    // An unrecognized option before the script operand (e.g. `node --env-file /dev/null -e ...`,
    // `ruby -E utf-8 -e ...`, `php -d display_errors=1 -r ...`, `lua -l os -e ...`): fail closed.
    if (!isBunOrDeno && hasUnrecognizedOption) return true;
    // A package runner's own commands (`bun test`, `bun install`, `deno task`) run no file named here.
    let fileWords = rest.slice(firstPositionalIndex);
    if (interpreterCwd !== cwd && fileWords.some((word) => wordReaches(word, interpreterCwd, reach))) return true;
    if (isBunOrDeno) {
      const beforeVerb = scanBunDenoOptions(rest, interpreterCwd, reach);
      if (beforeVerb === null) return true;
      interpreterCwd = beforeVerb.cwd;
      const verb = rest[beforeVerb.index];
      if (verb !== undefined) {
        if (beforeVerb.hasUnrecognizedFlag) return true;
        if (verb === 'repl' || (name === 'deno' && verb === 'eval')) return true;
        const afterVerb = rest.slice(beforeVerb.index + 1);
        if (name === 'bun' && verb === 'exec') {
          const afterExecOpts = scanBunDenoOptions(afterVerb, interpreterCwd, reach);
          if (afterExecOpts === null || afterExecOpts.hasUnrecognizedFlag) return true;
          const execTail = afterVerb.slice(afterExecOpts.index);
          if (execTail.length === 0) return true;
          const execText = execTail.join(' ');
          if (execText.trim() === '' || /[$`]/.test(execText) || hasFindPlaceholder(execText)) return true;
          return textReaches(execText, afterExecOpts.cwd, reach, depth + 1, undefined, inputArgs);
        }
        if (name === 'bun' && verb === 'x') {
          return bunXReaches(afterVerb, interpreterCwd, reach, depth, inputArgs, state);
        }
        if (verb === 'run') {
          const afterSubOpts = scanBunDenoOptions(afterVerb, interpreterCwd, reach);
          if (afterSubOpts === null || afterSubOpts.hasUnrecognizedFlag) return true;
          if (afterVerb.slice(0, afterSubOpts.index).some(isInlineOrPreloadFlag)) return true;
          interpreterCwd = afterSubOpts.cwd;
          const target = afterVerb[afterSubOpts.index];
          if (name === 'deno') {
            if (target === undefined || target.includes(':')) return true;
            fileWords = [target];
          } else {
            // `bun run` with no target lists scripts; `bun run <name>` checks package.json scripts
            // and falls back to PATH / node_modules/.bin commands.
            if (target === undefined) return inputArgs;
            if (!target.includes('/') && !/\.[cm]?[jt]sx?$/.test(target)) {
              const runTail = afterVerb.slice(afterSubOpts.index);
              if (runTail.some((word) => wordReaches(word, interpreterCwd, reach))) return true;
              return commandReaches(runTail, 0, interpreterCwd, reach, depth + 1, inputArgs, undefined, state);
            }
            fileWords = [target];
          }
        } else if (name === 'deno' && verb.includes(':')) {
          return true;
        } else if (!verb.includes('/') && !/\.[cm]?[jt]sx?$/.test(verb)) {
          const benign = name === 'bun' ? BUN_BENIGN_SUBCOMMANDS : DENO_BENIGN_SUBCOMMANDS;
          return !benign.has(verb);
        } else {
          fileWords = [verb];
        }
      } else {
        fileWords = [];
      }
    }
    // `fileWords` already starts at the first positional operand (after leading options or bun/deno subcommand).
    const fileWord = fileWords[0];
    if (fileWord === undefined) {
      return !(rest.length > 0 && rest.every((word) => BENIGN_INTERPRETER_QUERY_FLAGS.has(word)));
    }
    if (reach.probe.readText === undefined) return false;
    const file = expandedPaths(fileWord, interpreterCwd, reach.probe)[0];
    const text = file === undefined ? undefined : reach.probe.readText(file);
    // A script file that cannot be read (not there yet, written by this same command, too large) is not known not to
    // reach: it counts, as an unreadable shell script does.
    return text === undefined ? true : codeReaches(text, reach);
  }
  // A program named by a path: a script file of the project is read and judged in turn; a compiled file that is not one
  // of the system's own, or one that is not there yet (built by this same command), runs code this cannot read, which
  // with no sandbox around it counts.
  if (first.includes('/') || first.startsWith('~')) {
    if (path === undefined) {
      return reach.probe.readText !== undefined || unsandboxed(reach);
    }
    if (reach.probe.readText !== undefined) {
      const text = reach.probe.readText(path);
      if (text !== undefined && !isCompiledBinaryHead(text)) {
        const cleaned = text.includes('\u0000') ? text.replace(/\u0000/g, '') : text;
        const firstLine = cleaned.split('\n', 1)[0] ?? '';
        return scriptReaches(path, !firstLine.startsWith('#!') || /\b(?:ba|z|da|k|mk|fi|a)?sh\b/.test(firstLine), cwd, reach, depth);
      }
      if (unsandboxed(reach)) {
        const real = realOf(path, reach);
        return !SYSTEM_PROGRAM_FOLDERS.some((folder) => real.startsWith(folder) || path.startsWith(folder));
      }
    }
  }
  return false;
}

/**
 * Whether a command's text reaches: any segment runs a product program, names a GoodVibes home, clears the model's mark
 * or runs something this cannot resolve; a `cd` moves where the next segments' relative paths are read from.
 */
function textReaches(
  text: string,
  directory: string | undefined,
  reach: Reach,
  depth = 0,
  initialNamerefs?: ReadonlySet<string>,
  inputArgs = false,
): boolean {
  if (depth > MAX_DEPTH) return true;
  // Any of the product's own marks named (set, cleared, overridden, or handed to a program): see PRODUCT_MARK.
  if (PRODUCT_MARK.test(text)) return true;
  let cwd = directory;
  const walkState: SegmentWalkState = {
    caseDepth: 0,
    pendingCaseIn: false,
    namerefs: new Set(initialNamerefs),
    integers: new Set(),
  };
  for (const segment of splitShellCommand(text).segments) {
    const parsed = parseSegmentWords(segment, walkState.caseDepth > 0 || walkState.pendingCaseIn);
    if (parsed.unclosed) return true;
    const { argvRawWords: rawWords, argvWords: words, redirectTargets, rawRedirectTargets } = parsed;
    if (words.length === 0 && redirectTargets.length === 0) continue;
    // A substitution (`$(...)`, `<(...)`, `>(...)`, backticks) runs first: what it runs is read in turn.
    const scanned = scanShellSubstitutions(segment);
    if (scanned.unclosed) return true;
    for (const inner of scanned.substitutions) {
      if (textReaches(inner, cwd, reach, depth + 1)) return true;
    }
    const checkSub = (inner: string): boolean => textReaches(inner, cwd, reach, depth + 1, walkState.namerefs);
    const wordOrEmptyExpandedReaches = (word: string, raw: string | undefined): boolean => {
      if (wordReaches(word, cwd, reach, 0, walkState.namerefs, checkSub)) return true;
      if (raw !== undefined && (raw.includes('$') || raw.includes('`'))) {
        const stripped = shellWord(stripEmptyShellExpansions(raw));
        if (stripped.length > 0 && stripped !== word && wordReaches(stripped, cwd, reach, 0, walkState.namerefs, checkSub)) {
          return true;
        }
      }
      return false;
    };
    for (let i = 0; i < words.length; i += 1) {
      if (wordOrEmptyExpandedReaches(words[i]!, rawWords[i])) return true;
    }
    for (let i = 0; i < redirectTargets.length; i += 1) {
      if (wordOrEmptyExpandedReaches(redirectTargets[i]!, rawRedirectTargets[i])) return true;
    }
    if (words.length === 0) continue;
    if (commandReaches(words, 0, cwd, reach, depth, inputArgs, rawWords, walkState)) return true;
    let headIndex = 0;
    while (headIndex < words.length) {
      const word = words[headIndex]!;
      if (isEnvAssignmentToken(rawWords[headIndex] ?? word)) {
        headIndex += 1;
        continue;
      }
      if (word === 'then' || word === 'do' || word === 'else' || word === '!' || word === 'if' || word === 'elif' || word === 'while' || word === 'until' || word === '{') {
        headIndex += 1;
        continue;
      }
      if (word === 'builtin') {
        headIndex += 1;
        if (words[headIndex] === '--') headIndex += 1;
        continue;
      }
      if (word === 'command') {
        headIndex += 1;
        let queryOnly = false;
        while (headIndex < words.length && words[headIndex]!.startsWith('-') && words[headIndex] !== '-') {
          const flag = words[headIndex]!;
          if (flag === '--') { headIndex += 1; break; }
          if (flag === '-v' || flag === '-V' || /^-[A-Za-z]*[vV]/.test(flag)) queryOnly = true;
          headIndex += 1;
        }
        if (queryOnly) {
          headIndex = words.length;
          break;
        }
        continue;
      }
      break;
    }
    const head = headIndex < words.length ? words[headIndex] : undefined;
    if (head === 'popd') {
      cwd = undefined;
    } else if (head === 'cd' || head === 'pushd') {
      let targetIndex = headIndex + 1;
      while (targetIndex < words.length) {
        const arg = words[targetIndex]!;
        if (arg === '--') { targetIndex += 1; break; }
        if (arg === '-L' || arg === '-P' || arg === '-e' || arg === '-@' || /^-[LPe@]+$/.test(arg) || (head === 'pushd' && arg === '-n')) {
          targetIndex += 1;
          continue;
        }
        break;
      }
      const target = words[targetIndex];
      if (target === undefined) {
        cwd = head === 'cd' ? reach.probe.home : undefined;
      } else if (target === '-' || /[$`]/.test(target) || (head === 'pushd' && /^[+-]\d+$/.test(target))) {
        cwd = undefined;
      } else {
        cwd = expandedPaths(target, cwd, reach.probe)[0];
      }
    }
  }
  return false;
}

/**
 * Whether any of a call's commands runs one of the product's own programs to change something, reads or writes the
 * files under the GoodVibes home, or runs something whose reach this cannot resolve (when in doubt, it counts).
 * `directory` is where a relative path is read from when the command names none; `homes` are the GoodVibes home
 * directories as the caller resolved them (`<home>/.goodvibes` and the daemon's home); `probe` how it may read the file
 * system and the person's home. None given, only the words count.
 */
/** Whether a per-command or call-level `env` object is malformed or sets/carries anything reaching past the gate. */
function envReaches(env: unknown, cwd: string | undefined, reach: Reach): boolean {
  if (env === undefined) return false;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return true;
  const proto: unknown = Object.getPrototypeOf(env);
  if (proto !== Object.prototype && proto !== null) return true;
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (PRODUCT_MARK.test(key) || RUNS_MORE_CODE.test(key) || key === 'PATH' || key === 'HOME') return true;
    if (typeof value !== 'string') return true;
    if (PRODUCT_MARK.test(value) || HOME_VARIABLES.test(value)) return true;
    if (reach.homes.some((home) => value.includes(home))) return true;
    if (wordReaches(value, cwd, reach)) return true;
    for (const word of wordsOf(value)) {
      if (wordReaches(word, cwd, reach)) return true;
    }
  }
  return false;
}

export function reachesPastTheGate(commands: readonly ShellCommandAt[], directory: string | undefined, homes: readonly string[] = [], probe: ProductReachProbe = {}): boolean {
  if (commands.length === 0) return false;
  const reach: Reach = { homes: homes.map((home) => resolve(home)), probe };
  const directoryReaches = directory !== undefined && pathReaches(directory, reach);
  for (const command of commands) {
    const at = command.cwd === undefined
      ? directory
      : expandedPaths(command.cwd, directory, probe)[0] ?? (directory ? resolve(directory, command.cwd) : command.cwd);
    if (command.cwd !== undefined && !directoryReaches && (HOME_VARIABLES.test(command.cwd) || (at !== undefined && pathReaches(at, reach)))) return true;
    if (envReaches(command.env, at, reach)) return true;
    if (textReaches(command.text, at, reach)) return true;
  }
  return false;
}

/**
 * Whether a file a call writes is one that runs by itself later (gate/run-by-itself.ts: a git hook or a repository's
 * configuration, a folder's `.envrc`, a package's scripts, a project's runners and test set-up, a shell start-up file,
 * the login's ssh and git configuration, a service or timer folder, anything GoodVibes loads from a `.goodvibes`
 * folder), or a file put on the program search path. Writing it installs something that runs by itself, without this
 * gate seeing what it runs then.
 */
export function writesRunByItself(
  paths: readonly string[],
  directory: string | undefined,
  searchPath: readonly string[] = [],
  probe?: ProductReachProbe | undefined,
): boolean {
  const baseFolders = searchPath.filter((folder) => isAbsolute(folder)).map((folder) => resolve(folder));
  const folders = probe?.realPath
    ? [...new Set(baseFolders.flatMap((folder) => [folder, probe.realPath!(folder)]))]
    : baseFolders;
  for (const raw of paths) {
    let given: string;
    if (raw === '~') {
      if (!probe?.home) return true;
      given = resolve(probe.home);
    } else if (raw.startsWith('~/')) {
      if (!probe?.home) return true;
      given = resolve(probe.home, raw.slice(2));
    } else if (raw.startsWith('~')) {
      return true;
    } else {
      given = directory ? resolve(directory, raw) : resolve(raw);
    }
    if (pathRunsByItself(given, folders)) return true;
    const real = probe?.realPath ? probe.realPath(given) : undefined;
    if (real !== undefined && real !== given && pathRunsByItself(real, folders)) return true;
  }
  return false;
}
