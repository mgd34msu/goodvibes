import { createHash } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, ContainmentUnavailableError, runContained } from '@goodvibes/sandbox';

export interface TriggerApprovedAction {
  readonly version: 1;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
}

export interface TriggerActionGrant {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly createdAt: number;
  readonly confirmedAt: number;
  readonly confirmedBy: string;
  readonly digest: string;
  readonly approvedAction: TriggerApprovedAction;
}

export interface RegisterGrantInput {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly confirmedBy: string;
  readonly now?: number | undefined;
}

export type GrantVerification =
  | { readonly ok: true; readonly grant: TriggerActionGrant }
  | { readonly ok: false; readonly reason: string };

export interface GrantExecutionResult {
  readonly ok: boolean;
  readonly refused: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

const GRANT_REVISION_RE = /^grant-revision-v1:[0-9a-f]{32}$/;
const MAX_GRANT_ARGS = 128;
const MAX_ARG_BYTES = 8192;

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:[a-z0-9_-]{0,48}[_-])?(?:password|passwd|passphrase|secret(?:[_-]?key)?|client[_-]?secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|bearer(?:[_-]?token)?|token|private[_-]?key|signing[_-]?key|credential(?:s)?|authorization|proxy[_-]?authorization|(?:set[_-])?cookie|master[_-]?key|encryption[_-]?key|session[_-]?key)$/i;
const SENSITIVE_ARG_FLAG_CAMEL_RE =
  /^--?(?:[a-z][a-z0-9]{0,24})?(?:Password|Passwd|Passphrase|Secret|SecretKey|ClientSecret|ApiKey|APIKey|AccessToken|RefreshToken|AuthToken|IdToken|IDToken|BearerToken|Token|PrivateKey|SigningKey|Credentials?|Authorization|ProxyAuthorization|Cookie|SetCookie)$/;
const SENSITIVE_HEADER_NAME_RE =
  /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|api-key|x-auth-token|private-token|x-access-token|x-secret(?:-key)?|x-token)$/i;

const SHELL_INTERPRETER_BASENAMES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'mksh',
]);
const NODE_LIKE_BASENAMES = new Set(['node', 'nodejs', 'bun', 'deno']);
const SCRIPT_FLAG_INTERPRETERS = new Set(['perl', 'ruby', 'php']);
const COMMAND_WRAPPERS = new Set([
  'env', 'busybox', 'command', 'exec', 'nohup', 'timeout', 'nice', 'stdbuf', 'setsid', 'time', 'ionice', 'chrt', 'taskset',
]);
const MAX_WRAPPER_UNWRAP_DEPTH = 16;

const ENV_VALUE_FLAGS = new Set([
  '-u', '--unset', '-C', '--chdir', '-a', '--argv0',
]);
const ENV_SHORT_VALUE_FLAGS = new Set(['u', 'C', 'a']);
const EXEC_SHORT_VALUE_FLAGS = new Set(['a']);
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
const TIMEOUT_SHORT_VALUE_FLAGS = new Set(['k', 's']);
const NICE_SHORT_VALUE_FLAGS = new Set(['n']);
const STDBUF_VALUE_FLAGS = new Set(['-i', '-o', '-e', '--input', '--output', '--error']);
const STDBUF_SHORT_VALUE_FLAGS = new Set(['i', 'o', 'e']);
const TIME_VALUE_FLAGS = new Set(['-o', '-f', '--output', '--format']);
const TIME_SHORT_VALUE_FLAGS = new Set(['o', 'f']);
const IONICE_VALUE_FLAGS = new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid']);
const IONICE_SHORT_VALUE_FLAGS = new Set(['c', 'n', 'p', 'P', 'u']);
const CHRT_VALUE_FLAGS = new Set(['-T', '-P', '-D', '--sched-runtime', '--sched-period', '--sched-deadline']);
const CHRT_SHORT_VALUE_FLAGS = new Set(['T', 'P', 'D']);
// Note: `--inspect`, `--inspect-brk`, `--inspect-wait` (and Deno's `--lock`, `--env-file`, `--v8-flags`)
// only accept optional values via `=...` and NEVER consume a separate following argv token.
const BUN_VALUE_FLAGS = new Set([
  '--cwd', '-c', '--config', '--env-file', '--preload', '-r', '--require', '--import',
  '--port', '--conditions', '--tsconfig-override', '--define', '-d',
  '--loader', '--main-fields', '--target', '--tsconfig', '--title', '--shell',
  '--filter', '-F', '--install', '--max-http-header-size', '--dns-result-order',
  '--unhandled-rejections', '--console-depth', '--user-agent', '--fetch-preconnect',
  '--cpu-prof-name', '--cpu-prof-dir', '--cpu-prof-interval',
  '--heap-prof-name', '--heap-prof-dir', '--elide-lines',
]);
const BUN_SHORT_VALUE_FLAGS = new Set(['c', 'r', 'd', 'F']);
const DENO_VALUE_FLAGS = new Set([
  '-c', '--config', '--preload', '--log-level', '-L',
  '--import-map', '--ext', '--conditions', '--cert', '--seed', '--location',
]);
const DENO_SHORT_VALUE_FLAGS = new Set(['c', 'L']);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--conditions', '-C', '--env-file', '--env-file-if-exists',
  '--title', '--redirect-warnings', '--diagnostic-dir', '--inspect-port',
]);

/**
 * Returns true if a POSIX/GNU bundled short-flag token (e.g. `-iu`, `-vs`, `-tc`, `-ca`)
 * ends in a flag that consumes the next argv token as its argument. If a value-taking flag
 * appears earlier in the bundle (e.g. `-iuPATH`), the trailing chars are its attached value
 * and no subsequent argv token is consumed.
 */
function shortFlagBundleConsumesNextArg(tok: string, valueShortFlags: ReadonlySet<string>): boolean {
  if (!tok.startsWith('-') || tok.startsWith('--') || tok.length < 2) return false;
  for (let pos = 1; pos < tok.length; pos += 1) {
    const ch = tok[pos]!;
    if (valueShortFlags.has(ch)) {
      return pos === tok.length - 1;
    }
  }
  return false;
}

/**
 * Returns true if a short-flag bundle contains `target` before any value-taking short flag
 * (so `target` is actually parsed as a flag rather than part of an attached argument).
 */
function shortFlagBundleHasFlag(
  tok: string,
  target: string,
  valueShortFlags: ReadonlySet<string>,
): boolean {
  if (!tok.startsWith('-') || tok.startsWith('--') || tok.length < 2) return false;
  for (let pos = 1; pos < tok.length; pos += 1) {
    const ch = tok[pos]!;
    if (ch === target) return true;
    if (valueShortFlags.has(ch)) return false;
  }
  return false;
}

/**
 * Split a GNU/BSD `env -S` / `--split-string` payload into argv tokens respecting
 * single quotes, double quotes, and backslash escapes (`\_` -> space in GNU env).
 */
function splitEnvString(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inSingle) {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === "'" || raw[i + 1] === '\\')) {
        current += raw[i + 1]!;
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        current += next === '_' ? ' ' : next;
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === '_') {
        if (hasToken) {
          tokens.push(current);
          current = '';
          hasToken = false;
        }
        i += 1;
        continue;
      }
      if (next === 'c') {
        break;
      }
      current += next;
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function isSensitiveArgFlag(flag: string): boolean {
  return SENSITIVE_ARG_FLAG_RE.test(flag) || SENSITIVE_ARG_FLAG_CAMEL_RE.test(flag);
}

function redactHeaderArgValue(raw: string, extraSecrets?: readonly string[]): string {
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const headerName = raw.slice(0, colonIdx).trim();
    if (SENSITIVE_HEADER_NAME_RE.test(headerName)) {
      return `${raw.slice(0, colonIdx + 1)} [REDACTED]`;
    }
  }
  return redactLocalText(raw, extraSecrets);
}

function redactUserColonPass(raw: string, extraSecrets?: readonly string[]): string {
  const colonIdx = raw.indexOf(':');
  if (colonIdx >= 0 && colonIdx < raw.length - 1) {
    return `${redactLocalText(raw.slice(0, colonIdx), extraSecrets)}:[REDACTED]`;
  }
  return redactLocalText(raw, extraSecrets);
}

function redactArgvList(args: readonly string[], extraSecrets?: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && arg.startsWith('-')) {
      const flagPart = arg.slice(0, eqIdx);
      const valPart = arg.slice(eqIdx + 1);
      if (isSensitiveArgFlag(flagPart)) {
        out.push(`${flagPart}=[REDACTED]`);
        continue;
      }
      if (/^(?:--user|--proxy-user|-u|-U)$/.test(flagPart)) {
        out.push(`${flagPart}=${redactUserColonPass(valPart, extraSecrets)}`);
        continue;
      }
      if (/^(?:--header|-H)$/.test(flagPart)) {
        out.push(`${flagPart}=${redactHeaderArgValue(valPart, extraSecrets)}`);
        continue;
      }
    }

    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      const shortFlag = arg.slice(0, 2);
      const attached = arg.slice(2);
      if ((shortFlag === '-u' || shortFlag === '-U') && attached.includes(':')) {
        out.push(`${shortFlag}${redactUserColonPass(attached, extraSecrets)}`);
        continue;
      }
      if (shortFlag === '-H') {
        const redactedHeader = redactHeaderArgValue(attached, extraSecrets);
        if (redactedHeader !== attached) {
          out.push(`${shortFlag}${redactedHeader}`);
          continue;
        }
      }
      if ((shortFlag === '-p' || shortFlag === '-P') && !/^\d{1,5}$/.test(attached)) {
        out.push(`${shortFlag}[REDACTED]`);
        continue;
      }
    }

    out.push(redactLocalText(arg, extraSecrets));

    if (i + 1 < args.length) {
      if (isSensitiveArgFlag(arg)) {
        out.push('[REDACTED]');
        i += 1;
        continue;
      }
      if (/^(?:--user|--proxy-user|-u|-U)$/.test(arg)) {
        out.push(redactUserColonPass(args[i + 1]!, extraSecrets));
        i += 1;
        continue;
      }
      if (/^(?:--header|-H)$/.test(arg)) {
        out.push(redactHeaderArgValue(args[i + 1]!, extraSecrets));
        i += 1;
        continue;
      }
    }
  }
  return Object.freeze(out);
}

function posixSingleQuote(token: string): string {
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

function commandBasename(cmd: string): string {
  const base = cmd.split(/[\\/]/).pop() ?? cmd;
  return base.toLowerCase();
}

function isPythonBasename(base: string): boolean {
  return /^python(?:\d+(?:\.\d+)*)?$/.test(base);
}

export function extractEmbeddedInterpreterScripts(command: string, args: readonly string[]): string[] {
  let cmdBase = commandBasename(command);
  let remaining: readonly string[] = args;
  const scripts: string[] = [];
  const pushScript = (raw: string | undefined): void => {
    if (raw !== undefined && raw.trim().length > 0) {
      scripts.push(raw);
    }
  };

  // Unwrap leading command wrappers (`env`, `busybox`, `command`, `exec`, `nohup`, `timeout`, `nice`, `stdbuf`, etc.)
  let depth = 0;
  for (; depth < MAX_WRAPPER_UNWRAP_DEPTH && COMMAND_WRAPPERS.has(cmdBase) && remaining.length > 0; depth += 1) {
    let idx = 0;
    let expandedEnvSplit = false;
    if (cmdBase === 'env') {
      while (idx < remaining.length) {
        const tok = remaining[idx]!;
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-S' || tok === '--split-string') {
          const payload = remaining[idx + 1];
          if (payload !== undefined) {
            pushScript(payload);
            const splitTokens = splitEnvString(payload);
            remaining = [...splitTokens, ...remaining.slice(idx + 2)];
            idx = 0;
            expandedEnvSplit = true;
            break;
          }
          idx += 1;
          continue;
        }
        if (tok.startsWith('--split-string=')) {
          const payload = tok.slice('--split-string='.length);
          pushScript(payload);
          const splitTokens = splitEnvString(payload);
          remaining = [...splitTokens, ...remaining.slice(idx + 1)];
          idx = 0;
          expandedEnvSplit = true;
          break;
        }
        if (tok.startsWith('-') && !tok.startsWith('--') && tok.length >= 2) {
          const flags = tok.slice(1);
          // Walk short flags left-to-right so `-uS` treats `S` as the arg to `-u`, not `-S`.
          let sPos = -1;
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'S') {
              sPos = pos;
              break;
            }
            if (ENV_SHORT_VALUE_FLAGS.has(ch)) {
              break;
            }
          }
          if (sPos >= 0) {
            const attached = flags.slice(sPos + 1);
            const payload = attached.length > 0 ? attached : remaining[idx + 1];
            const afterIdx = attached.length > 0 ? idx + 1 : idx + 2;
            if (payload !== undefined) {
              pushScript(payload);
              const splitTokens = splitEnvString(payload);
              remaining = [...splitTokens, ...remaining.slice(afterIdx)];
              idx = 0;
              expandedEnvSplit = true;
              break;
            }
          }
        }
        if (ENV_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, ENV_SHORT_VALUE_FLAGS)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (expandedEnvSplit) {
        // Re-evaluate the expanded `env` argv on the next loop iteration (still under `env` so NAME=VAL & flags are stripped)
        continue;
      }
    } else if (cmdBase === 'command' || cmdBase === 'exec') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (cmdBase === 'exec' && (tok === '-a' || shortFlagBundleConsumesNextArg(tok, EXEC_SHORT_VALUE_FLAGS))) {
          idx += 1;
        }
      }
    } else if (cmdBase === 'nohup' || cmdBase === 'busybox' || cmdBase === 'setsid') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
      }
    } else if (cmdBase === 'timeout') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (TIMEOUT_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, TIMEOUT_SHORT_VALUE_FLAGS)) {
          idx += 1;
        }
      }
      // Skip mandatory <DURATION> positional argument
      if (idx < remaining.length) {
        idx += 1;
      }
    } else if (cmdBase === 'nice') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (tok === '-n' || tok === '--adjustment' || shortFlagBundleConsumesNextArg(tok, NICE_SHORT_VALUE_FLAGS)) {
          idx += 1;
        }
      }
    } else if (cmdBase === 'stdbuf') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (STDBUF_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, STDBUF_SHORT_VALUE_FLAGS)) {
          idx += 1;
        }
      }
    } else if (cmdBase === 'time') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (TIME_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, TIME_SHORT_VALUE_FLAGS)) {
          idx += 1;
        }
      }
    } else if (cmdBase === 'ionice') {
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (IONICE_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, IONICE_SHORT_VALUE_FLAGS)) {
          idx += 1;
        }
      }
    } else if (cmdBase === 'chrt' || cmdBase === 'taskset') {
      let hasPid = false;
      let hasCpuList = false;
      const emptySet: ReadonlySet<string> = new Set();
      while (idx < remaining.length && remaining[idx]!.startsWith('-')) {
        const tok = remaining[idx]!;
        idx += 1;
        if (tok === '--') break;
        if (
          tok === '-p'
          || tok === '--pid'
          || shortFlagBundleHasFlag(tok, 'p', cmdBase === 'chrt' ? CHRT_SHORT_VALUE_FLAGS : emptySet)
        ) {
          hasPid = true;
        }
        if (cmdBase === 'chrt') {
          if (CHRT_VALUE_FLAGS.has(tok) || shortFlagBundleConsumesNextArg(tok, CHRT_SHORT_VALUE_FLAGS)) {
            idx += 1;
          }
        } else {
          // `taskset -c`/`--cpu-list` switches the positional mask argument to CPU list format;
          // if the cpu-list immediately follows `-c`, consume it once and set `hasCpuList` so we
          // do NOT also skip the command name after the flag loop.
          if (tok.startsWith('--cpu-list=')) {
            hasCpuList = true;
          } else if (
            tok === '-c'
            || tok === '--cpu-list'
            || shortFlagBundleHasFlag(tok, 'c', emptySet)
          ) {
            if (idx < remaining.length && !remaining[idx]!.startsWith('-')) {
              idx += 1;
              hasCpuList = true;
            }
          }
        }
      }
      if (!hasPid && !hasCpuList && idx < remaining.length) {
        // Skip positional priority (`chrt`) or mask (`taskset`)
        idx += 1;
      }
    }
    if (idx >= remaining.length) break;
    cmdBase = commandBasename(remaining[idx]!);
    remaining = remaining.slice(idx + 1);
  }

  // Fail closed when excessive wrapper nesting hides the final command
  if (depth >= MAX_WRAPPER_UNWRAP_DEPTH && COMMAND_WRAPPERS.has(cmdBase) && remaining.length > 0) {
    pushScript([cmdBase, ...remaining].join(' '));
    return scripts;
  }

  if (SHELL_INTERPRETER_BASENAMES.has(cmdBase)) {
    const isFish = cmdBase === 'fish';
    const isCshFamily = cmdBase === 'csh' || cmdBase === 'tcsh';
    let sawCommandFlag = false;
    for (let i = 0; i < remaining.length; i += 1) {
      const tok = remaining[i]!;
      if (tok === '--' || tok === '-') {
        if (sawCommandFlag && i + 1 < remaining.length) {
          pushScript(remaining[i + 1]);
        }
        break;
      }
      if (tok === '-o' || tok === '+o' || tok === '-O' || tok === '+O' || tok === '--rcfile' || tok === '--init-file') {
        i += 1;
        continue;
      }
      if (tok.startsWith('--command=')) {
        pushScript(tok.slice('--command='.length));
        if (isFish) continue;
        break;
      }
      if (tok === '--command') {
        pushScript(remaining[i + 1]);
        if (isFish) {
          i += 1;
          continue;
        }
        break;
      }
      if (isFish) {
        if (tok === '-C' || tok === '--init-command') {
          pushScript(remaining[i + 1]);
          i += 1;
          continue;
        }
        if (tok.startsWith('--init-command=')) {
          pushScript(tok.slice('--init-command='.length));
          continue;
        }
        if (tok === '-c') {
          let nextIdx = i + 1;
          if (nextIdx < remaining.length && remaining[nextIdx] === '--') {
            nextIdx += 1;
          }
          pushScript(remaining[nextIdx]);
          i = nextIdx;
          continue;
        }
      } else if (isCshFamily) {
        if (tok === '-c') {
          let nextIdx = i + 1;
          if (nextIdx < remaining.length && remaining[nextIdx] === '--') {
            nextIdx += 1;
          }
          pushScript(remaining[nextIdx]);
          break;
        }
      } else if (tok === '-c') {
        // POSIX/bash/zsh/dash/ksh/ash/mksh `-c` is a boolean mode flag: option parsing continues
        // until `--`/`-` or the first non-option operand, which is the command string.
        sawCommandFlag = true;
        continue;
      }
      if (tok.startsWith('-') && !tok.startsWith('--')) {
        const flags = tok.slice(1);
        if (isFish) {
          let handledFishCmd = false;
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'c' || ch === 'C') {
              const attached = flags.slice(pos + 1);
              if (attached.length > 0) {
                pushScript(attached);
              } else {
                let nextIdx = i + 1;
                if (nextIdx < remaining.length && remaining[nextIdx] === '--') {
                  nextIdx += 1;
                }
                pushScript(remaining[nextIdx]);
                i = nextIdx;
              }
              handledFishCmd = true;
              break;
            }
          }
          if (handledFishCmd) continue;
        } else if (isCshFamily) {
          if (flags.includes('c')) {
            let nextIdx = i + 1;
            if (nextIdx < remaining.length && remaining[nextIdx] === '--') {
              nextIdx += 1;
            }
            pushScript(remaining[nextIdx]);
            break;
          }
          continue;
        } else {
          // POSIX-family short flag bundle: `-c` enables command mode; every `o`/`O` in the bundle
          // (whether mid-bundle like `-coe` or trailing like `-co`) consumes one option-name arg.
          let optionArgCount = 0;
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'c') {
              sawCommandFlag = true;
            } else if (ch === 'o' || ch === 'O') {
              optionArgCount += 1;
            }
          }
          i += optionArgCount;
          continue;
        }
      }
      if (tok.startsWith('+') && tok.length > 1) {
        const flags = tok.slice(1);
        let optionArgCount = 0;
        for (let pos = 0; pos < flags.length; pos += 1) {
          const ch = flags[pos]!;
          if (ch === 'o' || ch === 'O') {
            optionArgCount += 1;
          }
        }
        i += optionArgCount;
        continue;
      }
      if (tok.startsWith('--')) {
        continue;
      }
      if (sawCommandFlag) {
        pushScript(tok);
      }
      break;
    }
    return scripts;
  }

  if (isPythonBasename(cmdBase)) {
    for (let i = 0; i < remaining.length; i += 1) {
      const tok = remaining[i]!;
      if (tok === '--' || tok === '-m') break;
      if (tok === '-W' || tok === '-X' || tok === '-Q' || tok === '--check-hash-based-pycs') {
        i += 1;
        continue;
      }
      if (tok === '-c') {
        pushScript(remaining[i + 1]);
        break;
      }
      if (tok.startsWith('--')) {
        continue;
      }
      if (tok.startsWith('-')) {
        const flags = tok.slice(1);
        let foundScript = false;
        for (let pos = 0; pos < flags.length; pos += 1) {
          const ch = flags[pos]!;
          if (ch === 'c') {
            const attached = flags.slice(pos + 1);
            pushScript(attached.length > 0 ? attached : remaining[i + 1]);
            foundScript = true;
            break;
          }
          if (ch === 'W' || ch === 'X' || ch === 'Q') {
            if (pos === flags.length - 1) {
              i += 1;
            }
            break;
          }
          if (ch === 'm') {
            foundScript = true;
            break;
          }
        }
        if (foundScript) break;
        continue;
      }
      break;
    }
    return scripts;
  }

  if (NODE_LIKE_BASENAMES.has(cmdBase)) {
    const isBun = cmdBase === 'bun';
    const isDeno = cmdBase === 'deno';
    const isBunOrDeno = isBun || isDeno;
    const runtimeValueFlags = isBun ? BUN_VALUE_FLAGS : isDeno ? DENO_VALUE_FLAGS : NODE_VALUE_FLAGS;
    const runtimeShortValueFlags = isBun
      ? BUN_SHORT_VALUE_FLAGS
      : isDeno
        ? DENO_SHORT_VALUE_FLAGS
        : new Set(['r', 'C']);
    let seenPositional = false;
    for (let i = 0; i < remaining.length; i += 1) {
      const tok = remaining[i]!;
      if (tok === '--') break;
      if (
        !seenPositional
        && ((isBun && (tok === 'eval' || tok === 'exec')) || (isDeno && tok === 'eval'))
      ) {
        for (let j = i + 1; j < remaining.length; j += 1) {
          const candidate = remaining[j]!;
          if (candidate === '--') {
            pushScript(remaining[j + 1]);
            break;
          }
          if (
            runtimeValueFlags.has(candidate)
            || shortFlagBundleConsumesNextArg(candidate, runtimeShortValueFlags)
          ) {
            j += 1;
            continue;
          }
          if (!candidate.startsWith('-')) {
            pushScript(candidate);
            break;
          }
        }
        break;
      }
      if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print') {
        pushScript(remaining[i + 1]);
        i += 1;
        continue;
      }
      if (tok.startsWith('--eval=') || tok.startsWith('--print=')) {
        pushScript(tok.slice(tok.indexOf('=') + 1));
        continue;
      }
      if (tok.startsWith('-') && !tok.startsWith('--')) {
        const flags = tok.slice(1);
        let consumedScript = false;
        for (let pos = 0; pos < flags.length; pos += 1) {
          const ch = flags[pos]!;
          if (ch === 'e' || ch === 'p') {
            const attached = flags.slice(pos + 1);
            // If remainder is purely other single-letter flags like `-pe`, consume next arg as script
            if (attached.length > 0 && !/^[ep]+$/.test(attached)) {
              pushScript(attached);
            } else {
              pushScript(remaining[i + 1]);
              i += 1;
            }
            consumedScript = true;
            break;
          }
          if (runtimeShortValueFlags.has(ch)) {
            if (pos === flags.length - 1) {
              i += 1;
            }
            consumedScript = true;
            break;
          }
        }
        if (consumedScript) continue;
      }
      if (runtimeValueFlags.has(tok) || (isBunOrDeno && shortFlagBundleConsumesNextArg(tok, runtimeShortValueFlags))) {
        i += 1;
        continue;
      }
      if (!tok.startsWith('-')) {
        seenPositional = true;
      }
    }
    return scripts;
  }

  if (SCRIPT_FLAG_INTERPRETERS.has(cmdBase)) {
    for (let i = 0; i < remaining.length; i += 1) {
      const tok = remaining[i]!;
      if (tok === '--') break;
      if (cmdBase === 'perl') {
        if (tok === '-e' || tok === '-E') {
          pushScript(remaining[i + 1]);
          i += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--')) {
          const flags = tok.slice(1);
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'e' || ch === 'E') {
              const attached = flags.slice(pos + 1);
              if (attached.length > 0) {
                pushScript(attached);
              } else {
                pushScript(remaining[i + 1]);
                i += 1;
              }
              break;
            }
            if (ch === 'I' || ch === 'M' || ch === 'm' || ch === 'F') {
              if (pos === flags.length - 1) i += 1;
              break;
            }
          }
          continue;
        }
        continue;
      }
      if (cmdBase === 'ruby') {
        if (tok === '-e') {
          pushScript(remaining[i + 1]);
          i += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--')) {
          const flags = tok.slice(1);
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'e') {
              const attached = flags.slice(pos + 1);
              if (attached.length > 0) {
                pushScript(attached);
              } else {
                pushScript(remaining[i + 1]);
                i += 1;
              }
              break;
            }
            if (ch === 'I' || ch === 'r' || ch === 'C' || ch === 'E' || ch === 'K' || ch === 'F' || ch === 'W') {
              if (pos === flags.length - 1) i += 1;
              break;
            }
          }
          continue;
        }
        continue;
      }
      if (cmdBase === 'php') {
        if (tok === '-r' || tok === '-R' || tok === '-B' || tok === '-E') {
          pushScript(remaining[i + 1]);
          i += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--')) {
          const flags = tok.slice(1);
          for (let pos = 0; pos < flags.length; pos += 1) {
            const ch = flags[pos]!;
            if (ch === 'r' || ch === 'R' || ch === 'B' || ch === 'E') {
              const attached = flags.slice(pos + 1);
              if (attached.length > 0) {
                pushScript(attached);
              } else {
                pushScript(remaining[i + 1]);
                i += 1;
              }
              break;
            }
            if (ch === 'c' || ch === 'd' || ch === 'f' || ch === 'z' || ch === 't') {
              if (pos === flags.length - 1) i += 1;
              break;
            }
          }
          continue;
        }
        continue;
      }
    }
    return scripts;
  }

  return scripts;
}

export function validateGrantArgv(
  command: string,
  args?: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  const cmd = command.trim();
  if (!cmd) {
    throw new Error('Action grant command cannot be empty');
  }
  if (/[\0\r\n]/.test(cmd)) {
    throw new Error('Action grant command cannot contain NUL or newline characters');
  }
  if (/[;&|`$<>()]/.test(cmd)) {
    throw new Error('Action grant command must be a direct executable name or path, never a shell expression');
  }
  const argList = args ?? [];
  if (!Array.isArray(argList) || argList.length > MAX_GRANT_ARGS) {
    throw new Error(`Action grant args must contain at most ${MAX_GRANT_ARGS} entries`);
  }
  const validated: string[] = [];
  for (const a of argList) {
    if (typeof a !== 'string' || a.includes('\0') || a.length > MAX_ARG_BYTES) {
      throw new Error('Invalid action grant argument');
    }
    validated.push(a);
  }
  return { command: cmd, args: Object.freeze(validated) };
}

function validApprovedAction(approval: unknown): approval is TriggerApprovedAction {
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return false;
  const rec = approval as Record<string, unknown>;
  return Object.keys(rec).length === 4
    && rec.version === 1
    && typeof rec.command === 'string'
    && Array.isArray(rec.args)
    && rec.args.every((a) => typeof a === 'string')
    && (rec.cwd === null || typeof rec.cwd === 'string');
}

function sameAction(
  left: { readonly command: string; readonly args: readonly string[]; readonly cwd?: string | null | undefined },
  right: { readonly command: string; readonly args: readonly string[]; readonly cwd?: string | null | undefined },
): boolean {
  return left.command === right.command
    && (left.cwd ?? null) === (right.cwd ?? null)
    && left.args.length === right.args.length
    && left.args.every((arg, i) => arg === right.args[i]);
}

export function computeGrantDigest(id: string, action: TriggerApprovedAction): string {
  const canonical = JSON.stringify({
    v: 1,
    id,
    command: action.command,
    args: action.args,
    cwd: action.cwd,
  });
  const hex = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return `grant-revision-v1:${hex}`;
}

export function redactApprovedAction(
  action: TriggerApprovedAction,
  extraSecrets?: readonly string[],
): TriggerApprovedAction {
  return Object.freeze({
    version: action.version,
    command: redactLocalText(action.command, extraSecrets),
    args: redactArgvList(action.args, extraSecrets),
    cwd: action.cwd !== null ? redactLocalText(action.cwd, extraSecrets) : null,
  });
}

export function redactActionGrant(
  grant: TriggerActionGrant,
  extraSecrets?: readonly string[],
): TriggerActionGrant {
  return Object.freeze({
    ...grant,
    description: redactLocalText(grant.description, extraSecrets),
    command: redactLocalText(grant.command, extraSecrets),
    args: redactArgvList(grant.args, extraSecrets),
    ...(grant.cwd !== undefined ? { cwd: redactLocalText(grant.cwd, extraSecrets) } : {}),
    confirmedBy: redactLocalText(grant.confirmedBy, extraSecrets),
    approvedAction: redactApprovedAction(grant.approvedAction, extraSecrets),
  });
}

export function createActionGrant(
  input: RegisterGrantInput,
  previous?: TriggerActionGrant,
  extraSecrets?: readonly string[],
): TriggerActionGrant {
  const id = input.id.trim();
  if (!id || !/^[a-zA-Z0-9._:-]{1,80}$/.test(id)) {
    throw new Error('Action grant id must be 1-80 safe identifier characters');
  }
  const { command, args } = validateGrantArgv(input.command, input.args);
  const confirmedBy = redactLocalText(input.confirmedBy.trim(), extraSecrets);
  if (!confirmedBy) {
    throw new Error('An action grant must record who confirmed it');
  }
  const description = redactLocalText(input.description.trim(), extraSecrets);
  if (!description) {
    throw new Error('An action grant must carry a description of what it does');
  }
  const safeCwd = input.cwd !== undefined && input.cwd.trim().length > 0
    ? assertSafeWorkspaceDir(input.cwd.trim())
    : undefined;
  const now = input.now ?? Date.now();
  const base = { command, args, ...(safeCwd !== undefined ? { cwd: safeCwd } : {}) };

  const retained = previous?.id === id
    && sameAction(base, previous)
    && verifyActionGrant(previous, previous.digest).ok
    ? previous
    : undefined;

  const approvedAction: TriggerApprovedAction = retained
    ? retained.approvedAction
    : Object.freeze({ version: 1 as const, command, args, cwd: safeCwd ?? null });
  const digest = computeGrantDigest(id, approvedAction);

  return Object.freeze({
    id,
    description,
    ...base,
    createdAt: retained?.createdAt ?? now,
    confirmedAt: now,
    confirmedBy,
    digest,
    approvedAction,
  });
}

export function verifyActionGrant(
  grant: TriggerActionGrant | undefined,
  pinnedDigest: string,
  pinnedAction?: TriggerApprovedAction,
): GrantVerification {
  if (!grant) {
    return { ok: false, reason: 'Action grant is not registered; refusing to fire' };
  }
  if (!GRANT_REVISION_RE.test(grant.digest)) {
    return { ok: false, reason: `Action grant "${grant.id}" has an invalid revision digest` };
  }
  if (!validApprovedAction(grant.approvedAction)) {
    return { ok: false, reason: `Action grant "${grant.id}" has a corrupted approval record` };
  }
  try {
    validateGrantArgv(grant.command, grant.args);
  } catch (err) {
    return { ok: false, reason: `Action grant "${grant.id}" failed argv validation: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!sameAction(grant, grant.approvedAction)) {
    return { ok: false, reason: `Action grant "${grant.id}" was mutated after confirmation; refusing to fire` };
  }
  const recomputed = computeGrantDigest(grant.id, grant.approvedAction);
  if (grant.digest !== recomputed) {
    return { ok: false, reason: `Action grant "${grant.id}" content digest mismatch (tampered on disk); refusing to fire` };
  }
  if (grant.digest !== pinnedDigest) {
    return { ok: false, reason: `Trigger pin does not match current revision of action grant "${grant.id}"` };
  }
  if (pinnedAction !== undefined) {
    if (!validApprovedAction(pinnedAction) || !sameAction(grant, pinnedAction)) {
      return { ok: false, reason: `Action grant "${grant.id}" no longer matches trigger's independently pinned action` };
    }
  }
  return { ok: true, grant };
}

export async function executeActionGrant(
  grant: TriggerActionGrant | undefined,
  pinnedDigest: string,
  options?: {
    readonly pinnedAction?: TriggerApprovedAction | undefined;
    readonly requirePinnedAction?: boolean | undefined;
    readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
    readonly timeoutMs?: number | undefined;
    readonly defaultCwd?: string | (() => string | undefined) | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'required' | 'host-allowed' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  },
): Promise<GrantExecutionResult> {
  const extraSecrets = (): readonly string[] | undefined => options?.getExtraSecrets?.();
  if (options?.requirePinnedAction && options.pinnedAction === undefined) {
    return {
      ok: false,
      refused: true,
      exitCode: -1,
      stdout: '',
      stderr: '',
      error: 'Trigger is missing a valid independently pinned action record; refusing to fire',
    };
  }
  const verified = verifyActionGrant(grant, pinnedDigest, options?.pinnedAction);
  if (!verified.ok) {
    return { ok: false, refused: true, exitCode: -1, stdout: '', stderr: '', error: redactLocalText(verified.reason, extraSecrets()) };
  }
  const g = verified.grant;
  const resolvedDefaultCwd = typeof options?.defaultCwd === 'function' ? options.defaultCwd() : options?.defaultCwd;
  let cwd = g.cwd ?? resolvedDefaultCwd ?? process.cwd();
  try {
    cwd = assertSafeWorkspaceDir(cwd);
  } catch (err) {
    return { ok: false, refused: true, exitCode: -1, stdout: '', stderr: '', error: redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets()) };
  }
  const displayCmd = [g.command, ...g.args].map(posixSingleQuote).join(' ');
  let blockedReason = options?.isNeverRun?.(displayCmd, cwd);
  if (!blockedReason && options?.isNeverRun) {
    for (const embeddedScript of extractEmbeddedInterpreterScripts(g.command, g.args)) {
      blockedReason = options.isNeverRun(embeddedScript, cwd);
      if (blockedReason) break;
    }
  }
  if (blockedReason) {
    return {
      ok: false,
      refused: true,
      exitCode: -1,
      stdout: '',
      stderr: '',
      error: redactLocalText(`Blocked by never-run policy: ${blockedReason}`, extraSecrets()),
    };
  }
  const rawTimeout = options?.timeoutMs ?? 30_000;
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1_000, Math.min(rawTimeout, 120_000)) : 30_000;
  let res: Awaited<ReturnType<typeof runContained>>;
  try {
    res = await runContained([g.command, ...g.args], {
      cwd,
      workspaceRoot: cwd,
      useBubblewrap: options?.useBubblewrap ?? true,
      boundary: options?.boundary ?? 'required',
      ...(options?.isolateNetwork ? { isolateNetwork: true } : {}),
      timeoutMs,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof ContainmentUnavailableError) {
      return {
        ok: false,
        refused: true,
        exitCode: -1,
        stdout: '',
        stderr: '',
        error: redactLocalText(err.message, extraSecrets()),
      };
    }
    throw err;
  }
  const extra = extraSecrets();
  return {
    ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
    refused: false,
    exitCode: res.exitCode,
    stdout: redactLocalText(res.stdout, extra),
    stderr: redactLocalText(res.stderr, extra),
    ...(res.aborted
      ? { error: 'Action grant aborted' }
      : res.timedOut
        ? { error: 'Action grant timed out' }
        : {}),
  };
}
