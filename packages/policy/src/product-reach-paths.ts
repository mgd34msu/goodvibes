import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assistantFolder, temporaryFolderOf } from '@goodvibes/sandbox';
import { getWrapperValueFlags, type WalkedProgram } from './shell-ast/command-walk.ts';
import { braceValues, tooManyValues } from './shell-ast/brace-values.ts';
import {
  shellGlobMatches,
  stripRedirectFdPrefix,
} from './shell-ast/tokenizer.ts';
import {
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  type FetchArgWordLike,
} from './shell-ast/fetch-write-flags.ts';
import { remembered } from './shell-ast/judgment-cache.ts';
import { SSH_VALUE_FLAG_CHARS } from './shell-ast/ssh-options.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { collectProgramSameCommandWrites, isFolder, resolvePathFollowSymlinks, realPathOf } from './shell-ast/walk-paths.ts';
import { ownsItsInput, walkInput, type CallOfTool } from './tool-input.ts';

export { matchesBoolLongOpt, matchesLongOpt, matchLongOpt };

export type TurnInputParty =
  | { readonly party: 'owner' }
  | { readonly party: 'other'; readonly who?: string | undefined };

export const MODEL_NEVER_CAPABILITIES: ReadonlySet<string> = new Set([
  'settings.set',
  'settings.delete',
  'settings.allowedOrigins.add',
  'settings.allowedOrigins.remove',
  'decision.model.save',
  'autonomy.set',
  'session.setOverrides',
  'exposure.clear',
  'approval.resolve',
  'permissions.setMode',
  'permissions.mode.set',
  'permissions.neverRun.remove',
  'permissions.rules.add',
  'permissions.rules.revoke',
  'secrets.set',
  'secrets.setAll',
  'secrets.delete',
  'secrets.export',
  'drivers.setDefault',
  'drivers.setProvider',
  'drivers.accounts.add',
  'drivers.accounts.change',
  'drivers.accounts.remove',
  'drivers.auth.start',
  'drivers.auth.answer',
  'drivers.auth.logout',
  'drivers.mcp.signIn',
  'drivers.mcp.choose',
  'mcp.servers.add',
  'mcp.servers.importProjectConfig',
  'mcp.servers.remove',
  'mcp.servers.signIn',
  'mcp.servers.signOut',
  'modules.setEnabled',
  'daemon.update.install',
  'daemon.stop',
  'remote.pair',
  'remote.revoke',
]);

export const MODEL_NEVER_INPUT_KEYS = ['capabilityId', 'capability', 'id', 'method'] as const;

export function matchesModelNeverName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (MODEL_NEVER_CAPABILITIES.has(trimmed)) return true;
  const firstColon = trimmed.indexOf(':');
  if (firstColon >= 0) {
    const afterFirst = trimmed.slice(firstColon + 1).trim();
    if (afterFirst && MODEL_NEVER_CAPABILITIES.has(afterFirst)) return true;
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon > firstColon) {
      const afterLast = trimmed.slice(lastColon + 1).trim();
      if (afterLast && MODEL_NEVER_CAPABILITIES.has(afterLast)) return true;
    }
  }
  return false;
}

export function isModelNeverCapability(
  toolName: string,
  rawInput?: Readonly<Record<string, unknown>>,
): boolean {
  if (matchesModelNeverName(toolName)) return true;
  return walkInput(rawInput, undefined, (obj, _known, into) => {
    for (const key of MODEL_NEVER_INPUT_KEYS) {
      const val = obj[key];
      if (typeof val === 'string' && matchesModelNeverName(val)) return true;
    }
    for (const inner of [obj['metadata'], obj['subject']]) if (!Array.isArray(inner)) into(inner, undefined);
    return undefined;
  }) === true;
}

export interface ProductReachResult {
  readonly reachesProduct: boolean;
  readonly reason?: string | undefined;
  /** Nothing in it says that it does. There is more than can be looked at, and the reason says only that. */
  readonly isTooMuch?: boolean | undefined;
}

export interface ProductReachInput {
  /** Whose temporary folder in GoodVibes' data is not GoodVibes' own. */
  readonly sessionId?: string | undefined;
  readonly toolName: string;
  readonly workspaceRoot: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly ownsItsInput?: boolean | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly env?:Readonly<Record<string, string | undefined>> | undefined;
  /** What the scripts of the command find in TMPDIR, TEMP and TMP. */
  readonly knownFolders?: KnownFolders | undefined;
  /** The scripts of the command are read like a typed one: with known values filled in, and `x` for what is only text. */
  readonly scriptsInPlainForm?: boolean | undefined;
  /** Whether the command runs inside a verified OS sandbox (`bwrap`/`seatbelt`). When not `true`, unsandboxed build/run/binary guards fail closed. */
  readonly sandboxed?: boolean | undefined;
}

export const PRODUCT_PATH_KEYS: readonly string[] = [
  'path',
  'file',
  'target',
  'file_path',
  'filePath',
  'filepath',
  'source',
  'src',
  'destination',
  'dest',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'target_path',
  'targetPath',
  'notebook_path',
  'notebookPath',
  'uri',
  'fileUri',
  'file_uri',
  'directory',
  'dir',
  'root',
  'pattern',
  'glob',
  'grantRoot',
  'grant_root',
  'cwd',
  'working_dir',
  'workingDirectory',
  'basePath',
  'base_path',
  'search_path',
  'searchPath',
  'folder',
];

export const WRAPPER_HEAD_TOKENS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'builtin', 'exec', 'xargs']);
export const SUDO_VALUE_FLAGS = getWrapperValueFlags('sudo');
export const GOODVIBES_BIN_NAMES = new Set(['goodvibes', 'goodvibes-agent', 'goodvibes-daemon']);
export const RECURSIVE_SEARCH_CMD_NAMES = new Set([
  'find', 'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind',
  'tree', 'du', 'tar', 'gtar', 'bsdtar', 'zip', 'unzip', '7z', '7za', '7zz',
  'patch', 'rsync', 'cp', 'scp',
]);
export const FLAG_GATED_RECURSIVE_CMDS = new Set(['ls', 'dir', 'vdir', 'chmod', 'chown', 'chgrp']);
export const ANCESTOR_TARGET_CMD_NAMES = new Set(['ln', 'mv', 'rm']);

/**
 * Linear-time O(N) check for whether any single line contains a match of `headRe`
 * strictly before a match of `tailRe` (eliminates O(N^2) backtracking from `A[^\n]*B`).
 */
export function lineHasOrderedMatch(text: string, headRe: RegExp, tailRe: RegExp): boolean {
  for (const line of text.split(/\r?\n/)) {
    const first = headRe.exec(line);
    if (!first) continue;
    const rest = line.slice(first.index + first[0].length);
    if (tailRe.test(rest)) return true;
  }
  return false;
}

/** Where the command ends that goes on at `from`. What stands in the quotes that are open there is read as a command as well. */
function endOfCommand(line: string, from: number, open: string): { readonly end: number; readonly open: string } {
  let around = open;
  let quote = '';
  let depth = 0;
  for (let i = from; i < line.length; i += 1) {
    const char = line[i]!;
    if (char === '\\' && quote !== "'") i += 1;
    else if (quote !== '') quote = char === quote ? '' : quote;
    else if (around !== '' && char === around) around = '';
    else if (/["'`]/.test(char)) quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return { end: i, open: around };
    } else if (depth === 0 && /[;|&]/.test(char)) {
      const isRedirect = char !== ';' && (/[<>]/.test(line[i - 1] ?? '') || (char === '&' && line[i + 1] === '>'));
      if (!isRedirect) return { end: i, open: around };
    }
  }
  return { end: line.length, open: '' };
}

/** Whether a match of `headRe` stands before one of `tailRe` in the same command, not only in the same line. */
export function commandHasOrderedMatch(text: string, headRe: RegExp, tailRe: RegExp): boolean {
  if (!headRe.test(text)) return false;
  const heads = new RegExp(headRe, 'g');
  for (const line of text.split(/\r?\n/)) {
    let end = 0;
    let open = '';
    for (const { index, 0: head } of line.matchAll(heads)) {
      if (index < end) continue;
      for (let i = end; i < index; i += 1) {
        const char = line[i]!;
        if (char === '\\' && open !== "'") i += 1;
        else if (open === '' && /["'`]/.test(char)) open = char;
        else if (char === open) open = '';
      }
      const from = index + head.length;
      ({ end, open } = endOfCommand(line, from, open));
      if (tailRe.test(line.slice(from, end))) return true;
    }
  }
  return false;
}

const RECURSIVE_CMD_VALUE_SHORT_CHARS = new Set(['I', 'T', 'w']);
const RECURSIVE_CMD_VALUE_LONG_FLAGS = new Set([
  '--ignore', '--hide', '--tabsize', '--width', '--block-size', '--format',
  '--indicator-style', '--quoting-style', '--sort', '--time', '--time-style',
  '--reference', '--from',
]);
const RECURSIVE_CMD_BOOL_SHORT_CHARS = new Set([
  'a', 'A', 'b', 'B', 'c', 'C', 'd', 'D', 'f', 'F', 'g', 'G', 'h', 'H', 'i',
  'k', 'l', 'L', 'm', 'n', 'N', 'o', 'p', 'q', 'Q', 'r', 's', 'S', 't', 'u',
  'U', 'v', 'x', 'X', 'Z', '1', '@', 'P',
]);
const RECURSIVE_CMD_BOOL_LONG_FLAGS = new Set([
  '--all', '--almost-all', '--author', '--escape', '--directory', '--dired',
  '--classify', '--file-type', '--full-time', '--group-directories-first',
  '--no-group', '--human-readable', '--si', '--dereference-command-line',
  '--dereference-command-line-symlink-to-dir', '--inode', '--kibibytes',
  '--dereference', '--numeric-uid-gid', '--literal', '--quote-name', '--reverse',
  '--size', '--zero', '--changes', '--silent', '--quiet', '--verbose',
  '--no-preserve-root', '--preserve-root', '--no-dereference', '--context',
  '--help', '--version',
]);

export function hasRecursiveFlag(args: readonly string[], argBuiltFlags?: readonly boolean[]): boolean {
  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < args.length; i += 1) {
    const clean = args[i]!.replace(/^["']|["']$/g, '');
    if (clean === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    // Dynamic pre-`--` token (e.g. `F=-R; ls "$F" ~`) may expand to `-R` / `--recursive`: fail closed.
    if (argBuiltFlags?.[i]) return true;
    if (!clean.startsWith('-') || clean === '-') continue;
    // In GNU ls/dir/vdir/chmod/chown/chgrp, `--rec` is the shortest unambiguous prefix of `--recursive`
    // (avoiding `--reverse` in ls and `--reference` in chmod/chown/chgrp).
    if (matchesBoolLongOpt(clean, '--recursive', 5)) {
      return true;
    }
    if (clean.startsWith('--')) {
      if (!clean.includes('=')) {
        if (RECURSIVE_CMD_VALUE_LONG_FLAGS.has(clean)) {
          if (i + 1 < args.length) i += 1;
          continue;
        }
        if (!RECURSIVE_CMD_BOOL_LONG_FLAGS.has(clean)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }
    // Short clusters may include digits or symbols (e.g. `ls -1R`, `ls -R1`, macOS `ls -@R`).
    for (let pos = 1; pos < clean.length; pos += 1) {
      const ch = clean[pos]!;
      if (ch === 'R') return true;
      if (RECURSIVE_CMD_VALUE_SHORT_CHARS.has(ch)) {
        if (pos === clean.length - 1 && i + 1 < args.length) i += 1;
        break;
      }
      if (!RECURSIVE_CMD_BOOL_SHORT_CHARS.has(ch)) {
        prevFlagCouldTakeValue = true;
        break;
      }
    }
  }
  return false;
}
export const OPAQUE_CWD_IMPLICIT_CMDS = new Set([
  ...RECURSIVE_SEARCH_CMD_NAMES,
  'ls', 'dir', 'vdir', 'cat', 'head', 'tail', 'mv', 'rm', 'gtar', 'bsdtar', 'git',
  'egrep', 'fgrep', 'sed', 'gsed', 'sort', 'sponge', 'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk',
  'stat', 'chmod', 'chown', 'chgrp', 'ln', 'touch', 'tee', 'patch', 'unzip', 'zip',
  'dd', 'install', 'unlink', 'shred', 'truncate', 'mkdir', 'rmdir', 'pwd', 'realpath', 'readlink',
]);
/** What these are given is never the path of a file. */
export const TAKES_NO_PATHS: ReadonlySet<string> = new Set([
  'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'break', 'continue',
  'shift', 'sleep', 'cd', 'pushd', 'popd', 'dirs',
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'shopt',
  'alias', 'unalias', 'read', 'mapfile', 'readarray', 'let', 'trap', 'wait',
  'ps', 'id', 'groups', 'uname', 'uptime', 'free', 'seq',
]);
export const TERMINAL_DRIVERS = new Set(['tmux', 'screen', 'byobu', 'zellij', 'dtach', 'abduco', 'reptyr', 'ttyd', 'conspy']);
export const SCHEDULER_COMMANDS = new Set(['at', 'batch', 'crontab', 'launchctl', 'schtasks', 'expect', 'systemd-run']);
export const CONTAINER_RUNTIMES = new Set(['docker', 'podman', 'nerdctl', 'finch', 'docker-compose', 'podman-compose']);
export const SANDBOX_WRAPPER_COMMANDS = new Set(['bwrap', 'sandbox-exec', 'firejail', 'proot']);
export const DEBUGGER_COMMANDS = new Set(['gdb', 'gdb-multiarch', 'rust-gdb', 'cgdb', 'lldb']);
export const REMOTE_SHELLS = new Set(['ssh', 'mosh', 'autossh', 'slogin', 'scp', 'sftp']);
export const TAR_COMMANDS = new Set(['tar', 'gtar', 'bsdtar']);
export const AWK_COMMANDS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'busybox-awk']);
export const SED_COMMANDS = new Set(['sed', 'gsed']);
export const INLINE_INTERPRETERS = new Set([
  'python', 'python2', 'python3', 'pypy', 'pypy3',
  'node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node',
  'perl', 'ruby', 'php', 'lua', 'luajit',
  'osascript', 'pwsh', 'powershell', 'tclsh', 'wish',
  'rscript', 'julia', 'groovy', 'elixir', 'erl',
  'guile', 'racket', 'swift',
]);
export const CONTAINER_OTHER_SHORT_VALUE_FLAGS = new Set(['a', 'c', 'e', 'h', 'l', 'm', 'p', 'u', 'w']);
export const SYSTEM_PROGRAM_FOLDERS: readonly string[] = ['/usr/', '/bin/', '/sbin/', '/opt/', '/nix/', '/gnu/', '/System/', '/Library/'];
export const SSH_VALUE_FLAGS: ReadonlySet<string> = SSH_VALUE_FLAG_CHARS;
export const SCP_VALUE_FLAGS = new Set(['c', 'i', 'l', 'P', 'X']);
export const SFTP_VALUE_FLAGS = new Set(['B', 'b', 'c', 'i', 'l', 'P', 'R', 's', 'X']);
export const RSYNC_OTHER_SHORT_VALUE_FLAGS = new Set(['B', 'f', 'M', 'T']);
export const TAR_OTHER_SHORT_VALUE_FLAGS = new Set(['f', 'C', 'b', 'T', 'X', 'L', 'K', 'N', 'V', 'H', 'g']);
export const TAR_OTHER_SHORT_VALUE_FLAGS_FOR_F = new Set(['C', 'b', 'T', 'X', 'L', 'K', 'N', 'V', 'H', 'g']);

/**
 * Linear-time O(N) shell wrapper unwrapper (replaces catastrophic nested-quantifier regexes).
 * Also captures `sudo -D <dir>` / `env -C <dir>` directory changes and skips leading `VAR=val` assignments.
 */
export function unwrapSimpleWrappersLinear(seg: string): {
  readonly rawHead: string;
  readonly headBase: string;
  readonly restAfterHead: string;
  readonly chdirArgs: readonly string[];
  readonly envAssignments: readonly string[];
} {
  const tokens = seg.trim().split(/\s+/).filter(Boolean);
  const chdirArgs: string[] = [];
  const envAssignments: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    // Skip leading `VAR=val` shell env assignments (e.g. `FOO=1 cd ~`, `FOO=1 command cd ~`)
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_[\]]*\+?=/.test(tokens[i]!)) {
      envAssignments.push(tokens[i]!);
      i += 1;
    }
    if (i >= tokens.length) break;
    const raw = tokens[i]!.replace(/^["']|["']$/g, '');
    const slash = raw.lastIndexOf('/');
    const base = (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
    if (!WRAPPER_HEAD_TOKENS.has(base)) break;
    i += 1;
    if (base === 'sudo') {
      while (i < tokens.length) {
        const f = tokens[i]!;
        if (f === '--') { i += 1; break; }
        if (/^[A-Za-z_][A-Za-z0-9_[\]]*\+?=/.test(f)) { envAssignments.push(f); i += 1; continue; }
        if (!f.startsWith('-')) break;
        if ((f === '-D' || f === '--chdir') && i + 1 < tokens.length) {
          chdirArgs.push(tokens[i + 1]!);
          i += 2;
        } else if (f.startsWith('--chdir=')) {
          chdirArgs.push(f.slice('--chdir='.length));
          i += 1;
        } else if (f.startsWith('-D') && f.length > 2) {
          chdirArgs.push(f.slice(2));
          i += 1;
        } else if (SUDO_VALUE_FLAGS.has(f) && i + 1 < tokens.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
    } else if (base === 'env') {
      while (i < tokens.length) {
        const t = tokens[i]!;
        if (t === '--') { i += 1; break; }
        if ((t === '-C' || t === '--chdir') && i + 1 < tokens.length) {
          chdirArgs.push(tokens[i + 1]!);
          i += 2;
        } else if (t.startsWith('--chdir=')) {
          chdirArgs.push(t.slice('--chdir='.length));
          i += 1;
        } else if (t.startsWith('-C') && t.length > 2) {
          chdirArgs.push(t.slice(2));
          i += 1;
        } else if ((t === '-S' || t === '--split-string') && i + 1 < tokens.length) {
          const splitText = tokens[i + 1]!.replace(/^["']|["']$/g, '');
          for (const st of splitText.split(/\s+/).filter(Boolean)) {
            if (/^[A-Za-z_][A-Za-z0-9_[\]]*\+?=/.test(st)) envAssignments.push(st);
          }
          i += 2;
        } else if (t.startsWith('--split-string=')) {
          const splitText = t.slice('--split-string='.length).replace(/^["']|["']$/g, '');
          for (const st of splitText.split(/\s+/).filter(Boolean)) {
            if (/^[A-Za-z_][A-Za-z0-9_[\]]*\+?=/.test(st)) envAssignments.push(st);
          }
          i += 1;
        } else if (t.startsWith('-')) {
          i += t === '-u' && i + 1 < tokens.length ? 2 : 1;
        } else if (/^[A-Za-z_][A-Za-z0-9_[\]]*\+?=/.test(t)) {
          envAssignments.push(t);
          i += 1;
        } else {
          break;
        }
      }
    } else if (base === 'nice') {
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const f = tokens[i]!;
        i += f === '-n' && i + 1 < tokens.length ? 2 : 1;
      }
    } else if (base === 'xargs') {
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const f = tokens[i]!;
        if (f === '--') { i += 1; break; }
        i += (f === '-I' || f === '-n' || f === '-L' || f === '-P' || f === '-a' || f === '-d' || f === '-E') && i + 1 < tokens.length ? 2 : 1;
      }
    } else {
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const f = tokens[i]!;
        i += 1;
        if (f === '--') break;
      }
    }
  }
  const head = (tokens[i] ?? '').replace(/^["']|["']$/g, '');
  const slash = head.lastIndexOf('/');
  const headBase = (slash >= 0 ? head.slice(slash + 1) : head).toLowerCase();
  const restAfterHead = tokens.slice(i + 1).join(' ');
  return { rawHead: head, headBase, restAfterHead, chdirArgs, envAssignments };
}

export const SAFE_PRODUCT_READONLY_SUBCMD_RE = /^\s*(?:--version|-v|-V|--help|-h|help)\s*$/;
export const PRODUCT_HOME_LITERAL_RE = /(?:^|[\s/\\"'=<>(`;|&:,])\.goodvibes(?:[/\\]|$|[\s"'`;|&<>)\]:,}])|\$GOODVIBES_(?:DAEMON_)?HOME\b|\$\{GOODVIBES_(?:DAEMON_)?HOME\}|%GOODVIBES_(?:DAEMON_)?HOME%|\.gvbackup(?=$|[\s"'`;|&<>)\]:,/\\?*[\]{}])/i;
export const PRODUCT_ENV_MARK_RE = /\bGOODVIBES_[A-Z0-9_]+\b/;
export const GIT_RUNNING_KEY_PATTERN =
  'core\\.(?:hooksPath|fsmonitor|sshCommand|pager|editor|askPass|gitProxy|alternateRefsCommand|worktree)'
  + '|init\\.templateDir'
  + '|gpg\\.(?:[a-z0-9-]+\\.)?program'
  + '|gpg\\.ssh\\.defaultKeyCommand'
  + '|sequence\\.editor'
  + '|include\\.path'
  + '|includeIf\\.'
  + '|alias\\.'
  + '|filter\\.'
  + '|diff\\.'
  + '|difftool\\.'
  + '|merge\\.'
  + '|mergetool\\.'
  + '|credential(?:\\.[^\\s"\'=]+)?\\.helper'
  + '|uploadpack\\.packObjectsHook'
  + '|receive\\.procReceiveRefs'
  + '|protocol\\.[^\\s"\'=]+\\.allow'
  + '|remote\\.[^\\s"\'=]+\\.(?:uploadpack|receivepack|proxy|vcs)'
  + '|gc\\.recentObjectsHook'
  + '|pager\\.'
  + '|interactive\\.diffFilter'
  + '|hook\\.'
  + '|instaweb\\.'
  + '|web\\.browser'
  + '|browser\\.[^\\s"\'=]+\\.(?:cmd|path)'
  + '|guitool\\.[^\\s"\'=]+\\.cmd'
  + '|man\\.'
  + '|sendemail\\.'
  + '|submodule\\.(?:[^\\s"\'=]+\\.)?update'
  + '|maintenance\\.'
  + '|trailer\\.'
  + '|imap\\.'
  + '|http\\.'
  + '|url\\.'
  + '|safe\\.';
export const GIT_RUNNING_KEY_RE = new RegExp(`^(?:${GIT_RUNNING_KEY_PATTERN})`, 'i');
export const GIT_RUNNING_SECTIONS: ReadonlySet<string> = new Set([
  'core', 'alias', 'filter', 'diff', 'difftool', 'merge', 'mergetool', 'init', 'credential', 'fsmonitor', 'gpg',
  'hook', 'ssh', 'http', 'url', 'include', 'includeif', 'safe', 'uploadpack', 'receive',
  'sequence', 'protocol', 'remote', 'gc', 'pager', 'interactive', 'instaweb', 'web',
  'browser', 'guitool', 'man', 'sendemail', 'submodule', 'maintenance', 'trailer', 'imap',
]);
const GIT_HEAD_RE = /\bgit\b/i;
const GIT_EXEC_CONFIG_TAIL_RE = new RegExp(
  `(?:\\s-c\\s*["']?|\\s--config-env(?:=|\\s+)["']?|\\sconfig(?:\\s+--[a-z-]+)*\\s+["']?)(?:${GIT_RUNNING_KEY_PATTERN})`,
  'i',
);
export function hasGitExecConfigText(text: string): boolean {
  return lineHasOrderedMatch(text, GIT_HEAD_RE, GIT_EXEC_CONFIG_TAIL_RE);
}
export const GIT_EXEC_ENV_RE = /\b(?:GIT_SSH_COMMAND|GIT_SSH|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_EXTERNAL_DIFF|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_ASKPASS|GIT_PROXY_COMMAND)\s*\+?=/i;
const RUNS_MORE_CODE_ENV_CORE =
  'LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|GCONV_PATH|GLIBC_TUNABLES|BASH_FUNC_[^\\s=]+'
  + '|PYTHONPATH|PYTHONHOME|PYTHONINSPECT|PYTHONUSERBASE|PYTHONSTARTUP|PYTHONBREAKPOINT|PYTHONPLATLIBDIR'
  + '|NODE_PATH|NODE_OPTIONS|NODE_INSPECT[A-Z0-9_]*|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED'
  + '|BUN_OPTIONS|BUN_BE_BUN|BUN_INSPECT[A-Z0-9_]*|BUN_JSC_[A-Z0-9_]*|JSC_[A-Z0-9_]*'
  + '|PERL5LIB|PERLLIB|PERL5OPT|PERL5DB|PERL5DB_CMD'
  + '|RUBYLIB|RUBYOPT|GEM_PATH|GEM_HOME'
  + '|PHPRC|PHP_INI_SCAN_DIR|AWKPATH|AWKLIBPATH'
  + '|LUA_INIT(?:_5_[0-9]+)?|LUA_PATH(?:_5_[0-9]+)?|LUA_CPATH(?:_5_[0-9]+)?'
  + '|CARGO_BUILD_RUSTC_WRAPPER|CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER|CARGO_BUILD_RUSTC|CARGO_BUILD_RUSTDOC|CARGO_HOME|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTC|RUSTDOC|RUSTFLAGS|RUSTDOCFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_ENCODED_RUSTDOCFLAGS|CARGO_TARGET_[A-Z0-9_]+_(?:RUNNER|LINKER)'
  + '|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS'
  + '|DOTNET_STARTUP_HOOKS|CORECLR_PROFILER(?:_PATH)?'
  + '|BASH_ENV|ENV|ZDOTDIR|FPATH|SHELLOPTS|BASHOPTS|PS4|IFS|PROMPT_COMMAND'
  + '|TAR_OPTIONS|MAKEFLAGS|GNUMAKEFLAGS|MAKEFILES|GOFLAGS|GOENV'
  + '|WGETRC|CURL_HOME|LESSOPEN|LESSCLOSE|PAGER|MANPAGER|MANOPT|EDITOR|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|WGET_ASKPASS'
  + '|R_PROFILE|R_PROFILE_USER|R_ENVIRON|R_ENVIRON_USER'
  + '|OPENSSL_CONF|OPENSSL_ENGINES|OPENSSL_MODULES|SSL_CERT_FILE|SSL_CERT_DIR'
  + '|NPM_CONFIG_SCRIPT_SHELL|NPM_CONFIG_USERCONFIG|NPM_CONFIG_GLOBALCONFIG|NPM_CONFIG_ONLOAD_SCRIPT'
  + '|HOSTALIASES|RIPGREP_CONFIG_PATH|RSYNC_RSH|RSYNC_CONNECT_PROG'
  + '|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\\d+|GIT_CONFIG_VALUE_\\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG|GIT_DIR|GIT_COMMON_DIR|GIT_EXEC_PATH|GIT_SSH|GIT_SSH_COMMAND|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_TEMPLATE_DIR';
export const RUNS_MORE_CODE_ENV_RE = new RegExp(`^(?:${RUNS_MORE_CODE_ENV_CORE.replace('BASH_FUNC_[^\\s=]+', 'BASH_FUNC_.+')})$`, 'i');
export const RUNS_MORE_CODE_ASSIGN_RE = new RegExp(`(?:^|[\\s;|&(\`'"'])(?:${RUNS_MORE_CODE_ENV_CORE})\\s*\\+?=`, 'i');
export const SSH_EXEC_OPT_VAL_RE = /^\s*(?:LocalCommand|PermitLocalCommand|ProxyCommand|RemoteCommand|ProxyJump|KnownHostsCommand|Include|PKCS11Provider|SecurityKeyProvider)(?:\s*=|\s+)/i;
const SSH_HEAD_RE = /\b(?:ssh|mosh|autossh|slogin|scp|sftp)\b/i;
const SSH_EXEC_OPT_TAIL_RE = /(?:(?:^|\s)-[a-zA-Z0-9]*o\s*["']?(?:LocalCommand|PermitLocalCommand|ProxyCommand|RemoteCommand|ProxyJump|KnownHostsCommand|Include|PKCS11Provider|SecurityKeyProvider)|(?:^|[\s@\[])(?:localhost\.?|127\.\d{1,3}(?:\.\d{1,3}){0,3}|0\.0\.0\.0|::1|::ffff:127\.\d+\.\d+\.\d+)(?=$|[\s:\]/"']))/i;
const SSH_CONFIG_FILE_TAIL_RE = /(?:^|\s)-[a-zA-Z0-9]*[FJI](?:\s|\S)/;
const SFTP_EXEC_TAIL_RE = /(?:^|\s)-[a-zA-Z0-9]*[SDb](?:\s|\S)/;
const SCP_EXEC_TAIL_RE = /(?:^|\s)-[a-zA-Z0-9]*[SD](?:\s|\S)/;
export function hasSshExecOptText(text: string): boolean {
  return lineHasOrderedMatch(text, SSH_HEAD_RE, SSH_EXEC_OPT_TAIL_RE);
}
export function hasSshConfigFileText(text: string): boolean {
  return lineHasOrderedMatch(text, SSH_HEAD_RE, SSH_CONFIG_FILE_TAIL_RE) || lineHasOrderedMatch(text, /\bsftp\b/i, SFTP_EXEC_TAIL_RE) || lineHasOrderedMatch(text, /\bscp\b/i, SCP_EXEC_TAIL_RE);
}
export const PROC_SECRETS_RE = /\/proc\/(?:\d+|self|thread-self)\/(?:environ|cmdline|mem|maps|root(?:\/|$)|fd(?:\/|$))/i;
const DOCKER_HEAD_RE = /\b(?:docker|podman|nerdctl|finch)\b/i;
const DOCKER_VOLUME_DANGEROUS_VAL_RE = /^(?:[^:\s"']*\.goodvibes|\/:~|\$HOME|\$\{HOME\}|~\/?:|\/:\/)/i;
const DOCKER_MOUNT_DANGEROUS_SRC_RE = /^(?:src|source)=(?:[^,\s"']*\.goodvibes|\$HOME|\$\{HOME\}|~|\/$)/i;
export function hasDockerHomeMountText(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const first = DOCKER_HEAD_RE.exec(line);
    if (!first) continue;
    const rest = line.slice(first.index + first[0].length);
    const tokens = rest.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      let volVal: string | undefined;
      if (/^-[bdiknrtz]*v$/i.test(tok) || /^--volume$/i.test(tok)) {
        volVal = tokens[i + 1];
      } else if (/^-[bdiknrtz]*v=/i.test(tok)) {
        volVal = tok.slice(tok.indexOf('=') + 1);
      } else if (/^-[bdiknrtz]*v./i.test(tok)) {
        volVal = tok.slice(tok.toLowerCase().indexOf('v') + 1);
      } else if (/^--volume=/i.test(tok)) {
        volVal = tok.slice('--volume='.length);
      }
      if (volVal !== undefined) {
        const cleaned = volVal.replace(/^["']/, '');
        if (DOCKER_VOLUME_DANGEROUS_VAL_RE.test(cleaned)) return true;
        continue;
      }
      let mountVal: string | undefined;
      if (/^--mount$/i.test(tok)) {
        mountVal = tokens[i + 1];
      } else if (/^--mount=/i.test(tok)) {
        mountVal = tok.slice('--mount='.length);
      }
      if (mountVal !== undefined) {
        const cleaned = mountVal.replace(/^["']|["']$/g, '');
        for (const field of cleaned.split(',')) {
          if (DOCKER_MOUNT_DANGEROUS_SRC_RE.test(field)) return true;
        }
      }
    }
  }
  return false;
}
export const SEARCH_TOOL_NAME_RE = /(?:^|:)(?:glob|grep|grep_search|find|find_by_name|find_files|search|ripgrep|ls|list_dir|list_directory|listdir)$/i;
export const PATTERN_FIRST_SEARCH_CMDS = new Set(['rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind']);
// Fail-closed boolean flag allowlist for recursive search tools when `cmdBase` covers a GoodVibes home.
// Any flag NOT in this allowlist (e.g. `-o`, `-r` in rg, `--ignore-file`, `--label`, `--exclude-from`, `-L`, `-d`)
// is assumed to consume the following token as a flag value rather than treating that token as a narrowing path!
export const KNOWN_BOOLEAN_LONG_FLAGS = new Set([
  '--hidden', '--no-ignore', '--no-ignore-vcs', '--no-ignore-dot', '--files',
  '--files-with-matches', '--files-without-match', '--ignore-case', '--case-sensitive',
  '--smart-case', '--fixed-strings', '--word-regexp', '--line-regexp', '--line-number',
  '--no-line-number', '--invert-match', '--recursive', '--dereference-recursive',
  '--follow', '--all', '--human-readable', '--summarize', '--one-file-system',
  '--dirsfirst', '--full-path', '--absolute-path', '--no-heading', '--heading',
  '--vimgrep', '--json', '--count', '--count-matches', '--stats', '--multiline',
  '--pcre2', '--only-matching', '--quiet', '--silent', '--text', '--binary',
  '--null', '--print0', '--extended-regexp', '--perl-regexp', '--basic-regexp',
  '--with-filename', '--no-filename', '--unrestricted', '--prune', '--noreport',
]);
export function isKnownBooleanSearchFlag(cmd: string, flag: string): boolean {
  if (flag.startsWith('--')) {
    return flag.includes('=') || KNOWN_BOOLEAN_LONG_FLAGS.has(flag);
  }
  if (!/^-[a-zA-Z]+$/.test(flag)) return false;
  const letters = flag.slice(1);
  // Per-command boolean short flags (excluding value-taking short flags like -e/-f/-g/-t/-m/-A/-B/-C/-o/-L/-d/-r in rg)
  const allowedChars =
    cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep'
      ? 'iInlLvrRHhcwxFPqsauEobZ'
      : cmd === 'rg' || cmd === 'ripgrep'
        ? 'iInlLvHhcwxFPqsaSbuUFz'
        : cmd === 'fd' || cmd === 'fdfind'
          ? 'HIisLpaFlu0'
          : cmd === 'tree'
            ? 'adfghilnpqrstuxDFQ'
            : cmd === 'du'
              ? 'abchklmsxHLP'
              : cmd === 'ls'
                ? 'aAbBcCdDfFgGhHiIlLmMnNoOpPqQrRsStTuUvVxX1'
                : cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp'
                  ? 'cfhvRHLP'
                  : 'iInlvHhcwxqsa';
  for (const ch of letters) {
    if (!allowedChars.includes(ch)) return false;
  }
  return true;
}

export function shellQuoteArgv(argv: readonly string[]): string {
  return argv
    .map((arg) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(' ');
}

export function isPlainRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function decodeStrictBase64Command(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const compact = raw.replace(/\s+/g, '');
  if (
    compact.length === 0
    || compact.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  ) {
    return null;
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.includes(0)) return null;
  const decoded = bytes.toString('utf8').trim();
  return decoded || null;
}

export function isValidArgv(val: unknown): val is readonly string[] {
  return (
    Array.isArray(val)
    && val.length > 0
    && typeof val[0] === 'string'
    && val[0].trim().length > 0
    && val.every((el) => typeof el === 'string')
  );
}

export const NESTED_COMMAND_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'command',
  'cmd',
  'script',
  'argv',
  'args',
  'cmd_base64',
  'commands',
  'cwd',
  'working_dir',
  'workingDirectory',
  'env',
  'environment',
  'metadata',
  'subject',
]);

export function hasDisallowedNestedContainer(obj: Readonly<Record<string, unknown>>): boolean {
  for (const nestedKey of ['metadata', 'subject'] as const) {
    if (nestedKey in obj && obj[nestedKey] !== undefined) {
      const nested = obj[nestedKey];
      if (!isPlainRecord(nested)) return true;
      for (const key of NESTED_COMMAND_CONTAINER_KEYS) {
        if (key in nested && nested[key] !== undefined) return true;
      }
    }
  }
  return false;
}

/**
 * Validate whether `rawInput` (or its nested `metadata`/`subject` containers) carries any malformed
 * `commands[]` entry (non-string elements, invalid `cmd_base64`, orphan `args`, nested `commands`/command-bearing `metadata`/`subject`, or unsupported object shapes).
 */
export function hasMalformedRawInputCommands(call: CallOfTool): boolean {
  const { rawInput } = call;
  if (!rawInput || ownsItsInput(call)) return false;
  const checkEntryObj = (entry: Readonly<Record<string, unknown>>): boolean => {
    let hasBase = false;
    let hasAnyCmd = false;
    if ('commands' in entry && entry['commands'] !== undefined) {
      return true;
    }
    if (hasDisallowedNestedContainer(entry)) {
      return true;
    }
    for (const dirKey of ['cwd', 'working_dir', 'workingDirectory'] as const) {
      if (dirKey in entry && entry[dirKey] !== undefined) {
        if (typeof entry[dirKey] !== 'string' || !entry[dirKey].trim()) return true;
      }
    }
    for (const key of ['command', 'cmd', 'script'] as const) {
      if (key in entry && entry[key] !== undefined) {
        const val = entry[key];
        if (typeof val === 'string') {
          if (!val.trim()) return true;
          hasAnyCmd = true;
          if (key === 'command' || key === 'cmd') hasBase = true;
        } else if ((key === 'command' || key === 'cmd') && Array.isArray(val)) {
          if (!isValidArgv(val)) return true;
          hasAnyCmd = true;
          hasBase = true;
        } else {
          return true;
        }
      }
    }
    if ('argv' in entry && entry['argv'] !== undefined) {
      if (!isValidArgv(entry['argv'])) return true;
      hasAnyCmd = true;
      hasBase = true;
    }
    if ('args' in entry && entry['args'] !== undefined) {
      if (!Array.isArray(entry['args']) || !entry['args'].every((el) => typeof el === 'string')) return true;
      if (entry['args'].length > 0 && !hasBase) return true;
    }
    if ('cmd_base64' in entry && entry['cmd_base64'] !== undefined) {
      if (decodeStrictBase64Command(entry['cmd_base64']) === null) return true;
      hasAnyCmd = true;
    }
    return !hasAnyCmd;
  };
  const checkContainer = (obj: Readonly<Record<string, unknown>>, allowNestedMetadata: boolean): boolean => {
    if (!allowNestedMetadata && hasDisallowedNestedContainer(obj)) return true;
    if (!('commands' in obj) || obj['commands'] === undefined) return false;
    const list = obj['commands'];
    if (!Array.isArray(list) || list.length === 0) return true;
    for (const item of list as unknown[]) {
      if (typeof item === 'string') {
        if (!item.trim()) return true;
      } else if (Array.isArray(item)) {
        if (!isValidArgv(item)) return true;
      } else if (isPlainRecord(item)) {
        if (checkEntryObj(item)) return true;
      } else {
        return true;
      }
    }
    return false;
  };
  if (checkContainer(rawInput, true)) return true;
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      if (checkContainer(nested as Readonly<Record<string, unknown>>, false)) return true;
    }
  }
  return false;
}

/**
 * Extract all verifiable command strings from polymorphic `rawInput` fields
 * (`command` + optional `args`, `cmd`, `argv`, `cmd_base64`, `script`, `commands` — supporting
 * `string`, `string[]` argv, and plain object `{ cmd, command, argv, cmd_base64, script, args, cwd, working_dir }`,
 * including nested `rawInput.metadata` and Muse MSP `rawInput.subject` objects).
 * Uses `shellQuoteArgv` for `string[]` argv so embedded shell args stay intact.
 */
export function extractCommandCandidatesFromRawInput(
  rawInput?: Readonly<Record<string, unknown>>,
  topLevelCommand?: string,
): string[] {
  if (!rawInput) return [];
  const out: string[] = [];
  const fallbackCmd = topLevelCommand?.trim() || undefined;
  const extractEntry = (obj: Readonly<Record<string, unknown>>, allowFallbackCmd: boolean, allowCommandsArray: boolean): string[] => {
    const localOut: string[] = [];
    const pushVal = (val: unknown, companionArgs?: unknown): boolean => {
      const extraArgs =
        Array.isArray(companionArgs)
        && companionArgs.length > 0
        && companionArgs.every((el) => typeof el === 'string')
          ? (companionArgs as string[])
          : undefined;
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        if (extraArgs) {
          localOut.push(shellQuoteArgv([trimmed, ...extraArgs]));
          if (/\s/.test(trimmed)) {
            localOut.push(`${trimmed} ${shellQuoteArgv(extraArgs)}`);
            localOut.push(trimmed);
          }
        } else {
          localOut.push(trimmed);
        }
        return true;
      } else if (isValidArgv(val)) {
        localOut.push(shellQuoteArgv(extraArgs ? [...val, ...extraArgs] : val));
        return true;
      }
      return false;
    };
    const hadCommand = pushVal(obj['command'], obj['args']);
    const hadCmd = pushVal(obj['cmd'], obj['args']);
    const hadArgv = pushVal(obj['argv'], obj['args']);
    if (allowFallbackCmd && !hadCommand && !hadCmd && !hadArgv && fallbackCmd && Array.isArray(obj['args']) && obj['args'].length > 0) {
      pushVal(fallbackCmd, obj['args']);
    }
    pushVal(obj['script']);
    if (typeof obj['cmd_base64'] === 'string' && obj['cmd_base64'].trim()) {
      const decoded = decodeStrictBase64Command(obj['cmd_base64']);
      if (decoded) localOut.push(decoded);
    }
    if (allowCommandsArray && Array.isArray(obj['commands'])) {
      const valid: string[] = [];
      for (const c of obj['commands'] as unknown[]) {
        if (typeof c === 'string' && c.trim()) {
          const t = c.trim();
          valid.push(t);
          localOut.push(t);
        } else if (isValidArgv(c)) {
          const quoted = shellQuoteArgv(c);
          valid.push(quoted);
          localOut.push(quoted);
        } else if (isPlainRecord(c)) {
          const entryCmds = extractEntry(c, false, false);
          for (const ec of entryCmds) {
            localOut.push(ec);
          }
          if (entryCmds[0]) valid.push(entryCmds[0]);
        }
      }
      if (valid.length > 1) {
        localOut.push(valid.join(' && '));
      }
    }
    return localOut;
  };
  for (const c of extractEntry(rawInput, true, true)) out.push(c);
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const c of extractEntry(nested as Readonly<Record<string, unknown>>, true, true)) out.push(c);
    }
  }
  return [...new Set(out)];
}

export function resolveDefaultGoodVibesHomes(env?: Readonly<Record<string, string | undefined>>): string[] {
  const homes = new Set<string>();
  const home = env?.['HOME']?.trim() || homedir();
  if (home) {
    for (const p of [join(home, '.goodvibes'), join(home, '.goodvibes', 'v3'), join(home, '.goodvibes', 'v4'), join(home, '.goodvibes', 'next')]) {
      homes.add(resolve(p));
      try { homes.add(realPathOf(p)); } catch { /* ignore */ }
    }
  }
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const envHome = env?.[envKey]?.trim();
    if (envHome) {
      homes.add(resolve(envHome));
      try { homes.add(realPathOf(envHome)); } catch { /* ignore */ }
    }
  }
  return [...homes];
}

export const GOODVIBES_HOME_VAR_RE = /\$\{?GOODVIBES_(?:DAEMON_)?HOME\}?/;
export const HOME_VAR_RE = /\$\{HOME\}|\$HOME\b/;
export const HOME_VAR_GLOBAL_RE = /\$\{HOME\}|\$HOME\b/g;
export const HOME_EXPANSION_RE = /\$\{HOME(?:\[[^\]]*\])?(?:[:#%/+?=^,@-][^}]*)?\}|\$HOME\b/g;
export const SHELL_GLOB_ONLY_RE = /[*?[{]|[@+!]\(/;
export const SHELL_GLOB_OR_VAR_RE = /[*?[{$`]|[@+!]\(/;
export const HARNESS_GLOB_META_RE = /[*?[{]|[@+!]\(/;
export const HARNESS_DOT_DOT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
export const MAX_HARNESS_BRACE_DEPTH = 3;
export const HARNESS_EXPLICIT_BASE_KEYS: readonly string[] = [
  'path',
  'directory',
  'dir',
  'root',
  'basePath',
  'base_path',
  'search_path',
  'searchPath',
  'folder',
];

export function decodeFileUriStrict(raw: string): string | null {
  if (/^file:\/\//i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

export function substituteHarnessHomeVars(text: string, homeDir: string): string | null {
  if (GOODVIBES_HOME_VAR_RE.test(text)) return null;
  if (HOME_VAR_RE.test(text)) {
    if (!homeDir) return null;
    return text.replace(HOME_VAR_GLOBAL_RE, () => homeDir);
  }
  return text;
}

/**
 * Bounded `{a,b}` brace expansion performed BEFORE `path.resolve` so `..`
 * segments cannot cancel brace tokens and every alternative (including
 * absolute, `~`, `file://`, and `..` branches) is checked independently.
 * Returns `null` (fail closed) on unbalanced braces, nesting deeper than
 * `MAX_HARNESS_BRACE_DEPTH`, or when there are too many values to tell where they lead.
 */
export function expandHarnessBraces(raw: string, baseDir: string, homes: StateHomes, asGiven = raw): readonly string[] | null {
  if (!raw.includes('{') && !raw.includes('}')) return [raw];
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '{') {
      depth += 1;
      if (depth > MAX_HARNESS_BRACE_DEPTH) return null;
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return null;
    }
  }
  if (depth !== 0) return null;
  return valuesLookedAt(raw, baseDir, homes, asGiven);
}

function valuesLookedAt(raw: string, baseDir: string, homes: StateHomes, asGiven: string): readonly string[] | null {
  const { values, isUnclear } = braceValues(raw, { cwd: baseDir, names: homes });
  if (!isUnclear) return values;
  homes.tooMany?.set(asGiven.trim(), tooManyValues(asGiven.trim()));
  return null;
}

export function expandLeadingTildeWithoutResolve(text: string, homeDir: string): string | null {
  if (text === '~') {
    return homeDir ? resolve(homeDir) : null;
  }
  if (text.startsWith('~/')) {
    if (!homeDir) return null;
    const homeAbs = resolve(homeDir);
    const homePrefix = homeAbs.endsWith(sep) ? homeAbs : `${homeAbs}${sep}`;
    return `${homePrefix}${text.slice(2)}`;
  }
  if (text.startsWith('~')) {
    // `~otheruser`: fail closed rather than guessing another account's home.
    return null;
  }
  return text;
}

/**
 * Returns true if a path segment is a literal `..` OR a glob/character-class/extglob segment
 * capable of matching `..` (e.g. `.[.]`, `.?`, `.*`, `[.].`, `[.][.]`, `.[!a]`, `.[^a]`, `@(..)`).
 * Under `shopt -u globskipdots`, POSIX `dash`/`ash`, Bash <5.2, or permissive glob engines,
 * such segments traverse to the parent directory.
 */
function globSegmentCanMatchParentDir(seg: string): boolean {
  if (seg === '..') return true;
  if (!seg) return false;
  if (!/[*?[]/.test(seg) && !/[?*+@!]\(/.test(seg)) return false;
  // Extglob negation `!(...)` or `.!(...)` matches `..` regardless of inner pattern;
  // dot-prefixed extglobs (`.@(.)`, `.+(.)`, `.?(.)`) or extglobs containing `.` can also match `..`.
  if (/^\.?!\(/.test(seg) || /^\.[?*+@]\(/.test(seg) || /^[?*+@!]\([^)]*\.[^)]*\)/.test(seg)) {
    return true;
  }
  if (seg.startsWith('.') || seg.startsWith('[')) {
    return shellGlobMatches(seg, '..');
  }
  return false;
}

function countGlobParentSegments(text: string, globIndex: number): number {
  const rawPrefix = text.slice(0, globIndex);
  const lastSlash = Math.max(rawPrefix.lastIndexOf('/'), rawPrefix.lastIndexOf('\\'));
  const tailFromGlobSeg = text.slice(lastSlash + 1);
  let count = 0;
  for (const seg of tailFromGlobSeg.split(/[\\/]/)) {
    if (globSegmentCanMatchParentDir(seg)) {
      count += 1;
    }
  }
  return count;
}

/** A name with pairs of brackets in it. One that ends behind the next `/`, as in `[a/b]`, is none of them. */
const BRACKETED_NAME_RE = /^[^[\]]*(?:\[(?![!^]\])[^[\]]+\][^[\]]*)+$/;

/**
 * Whether a path with a pattern in it leads to one of `homes`, when `folders` are where the first name with a pattern is
 * looked for and `index` is where the pattern begins. Undefined for a name such as `[Client] site`, which leads there only
 * read as it stands: as a pattern, where each pair of brackets is one character, it is no name on the way.
 */
function patternLeadsHome(text: string, index: number, folders: readonly string[], homes: StateHomes): boolean | undefined {
  const near = folders.filter((folder) => pathTouchesOrContainsHome(folder, homes, true));
  if (near.length === 0) return false;
  const name = text.slice(text.lastIndexOf('/', index) + 1).split('/', 1)[0] ?? '';
  if (/[\\$`~]/.test(text) || !BRACKETED_NAME_RE.test(name) || /[*?{}=:]|[@+!]\(/.test(name)) return true;
  const letters = name.split(/\[[^\]]*\]/).map((piece) => piece.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  const pattern = new RegExp(`^${letters.join('[^/]')}$`, 'iu');
  const isOnTheWay = near.some((folder) => {
    if (pathTouchesOrContainsHome(folder, homes, false)) return true;
    if (homes.some((home) => isAtOrBelow(folder, home) && pattern.test(relative(folder, home).split(sep, 1)[0] ?? ''))) return true;
    try {
      return readdirSync(folder).some((entry) => pattern.test(entry) && pathTouchesOrContainsHome(join(folder, entry), homes, true));
    } catch {
      return true;
    }
  });
  return isOnTheWay || undefined;
}

export function harnessVariantReachesHomes(
  variant: string,
  baseDir: string,
  gvHomes: readonly string[],
  homeDir: string,
  enclosingAncestorCounts: boolean,
): boolean {
  const decoded = decodeFileUriStrict(variant.trim());
  if (decoded === null) return true;
  if (decoded.length === 0) return false;
  const substituted = substituteHarnessHomeVars(decoded, homeDir);
  if (substituted === null) return true;
  const text = expandLeadingTildeWithoutResolve(substituted, homeDir);
  if (text === null) return true;

  // Detect glob/brace metacharacters BEFORE calling `path.resolve`, so `..`
  // segments (or globbed parent-traversal like `.[.]` / `.?`) cannot cancel tokens.
  const glob = HARNESS_GLOB_META_RE.exec(text);
  if (glob) {
    const rawPrefix = text.slice(0, glob.index);
    const rawSuffix = text.slice(glob.index);
    if (
      HARNESS_DOT_DOT_SEGMENT_RE.test(rawSuffix)
      || countGlobParentSegments(text, glob.index) > 0
      || rawSuffix.includes('~')
      || rawSuffix.includes('$')
    ) {
      return true;
    }
    let baseDirResolved: string;
    let baseDirFollowed: string;
    if (rawPrefix.length === 0) {
      baseDirResolved = resolve(baseDir);
      baseDirFollowed = resolvePathFollowSymlinks('/', baseDir);
    } else if (rawPrefix.endsWith('/') || rawPrefix.endsWith(sep)) {
      baseDirResolved = resolve(baseDir, rawPrefix);
      baseDirFollowed = resolvePathFollowSymlinks(baseDir, rawPrefix);
    } else {
      baseDirResolved = dirname(resolve(baseDir, `${rawPrefix}x`));
      baseDirFollowed = dirname(resolvePathFollowSymlinks(baseDir, `${rawPrefix}x`));
    }
    const leads = patternLeadsHome(text, glob.index, [...new Set([baseDirResolved, baseDirFollowed])], gvHomes);
    if (leads !== undefined) return leads;
  }

  const given = resolve(baseDir, text);
  if (pathTouchesOrContainsHome(given, gvHomes, enclosingAncestorCounts)) return true;
  const followed = resolvePathFollowSymlinks(baseDir, text);
  return followed !== given && pathTouchesOrContainsHome(followed, gvHomes, enclosingAncestorCounts);
}

export function harnessPathReachesHomes(
  raw: string,
  baseDir: string,
  gvHomes: StateHomes,
  homeDir: string,
  enclosingAncestorCounts: boolean,
): boolean {
  const decoded = decodeFileUriStrict(raw.trim());
  if (decoded === null) return true;
  if (decoded.length === 0) return false;
  const substituted = substituteHarnessHomeVars(decoded, homeDir);
  if (substituted === null) return true;
  const variants = expandHarnessBraces(substituted, baseDir, gvHomes, raw);
  if (variants === null) return true;
  return variants.some((variant) =>
    harnessVariantReachesHomes(variant, baseDir, gvHomes, homeDir, enclosingAncestorCounts),
  );
}

function expandShellBraces(raw: string, baseDir: string, homes: StateHomes, asGiven: string): readonly string[] | null {
  if (!raw.includes('{') && !raw.includes('}')) return [raw];
  // Validate balanced non-`${...}` braces and nesting depth before expanding.
  let depth = 0;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      i += 2;
      continue;
    }
    if (raw[i] === '$' && raw[i + 1] === '{') {
      let paramDepth = 1;
      let j = i + 2;
      while (j < raw.length && paramDepth > 0) {
        if (raw[j] === '\\' && j + 1 < raw.length) {
          j += 2;
          continue;
        }
        if (raw[j] === '{') paramDepth += 1;
        else if (raw[j] === '}') paramDepth -= 1;
        j += 1;
      }
      if (paramDepth !== 0) return null;
      i = j;
      continue;
    }
    if (raw[i] === '{') {
      depth += 1;
      if (depth > MAX_HARNESS_BRACE_DEPTH) return null;
    } else if (raw[i] === '}') {
      depth -= 1;
      if (depth < 0) return null;
    }
    i += 1;
  }
  if (depth !== 0) return null;
  return valuesLookedAt(raw, baseDir, homes, asGiven);
}

export function substituteShellHomeVars(text: string, homeDir: string): string | null {
  if (GOODVIBES_HOME_VAR_RE.test(text)) return null;
  HOME_EXPANSION_RE.lastIndex = 0;
  if (HOME_EXPANSION_RE.test(text)) {
    HOME_EXPANSION_RE.lastIndex = 0;
    if (!homeDir) return null;
    return text.replace(HOME_EXPANSION_RE, () => homeDir);
  }
  return text;
}

const MAX_ASSIGNED_VALUES_PER_VAR = 16;
const MAX_ASSIGNED_VAR_EXPANSIONS = 32;
const MAX_ASSIGNED_VAR_PASSES = 16;
/** Of all that a text can come to together: a value that holds itself more than once gets larger than the memory otherwise. */
const MAX_ASSIGNED_VAR_CHARS = 4 * 1024 * 1024;

/**
 * Build a map of variable names to their tracked concrete assignment values from shell-AST
 * assignments (`VAR=val`, `VAR+=val`) and optional environment entries.
 */
const OPAQUE_ASSIGNED_VAR_MARKER = '$(__gv_opaque_var__)';

const variablesIn = (text: string): string[] => Array.from(text.matchAll(/\$(?:\{!?)?([A-Za-z_]\w*)/g), (found) => found[1]!);

export function buildShellAssignedVarMap(
  assignments: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  /** The names that stand in the values of each name, and all of them together. */
  const namesIn = new Map<string, Set<string>>();
  const standInValues = new Set<string>();
  const put = (name: string, val: string): void => {
    let list = map.get(name);
    if (!list) {
      list = [];
      map.set(name, list);
    }
    if (list.length < MAX_ASSIGNED_VALUES_PER_VAR && !list.includes(val)) {
      list.push(val);
      if (!val.includes('$')) return;
      const named = namesIn.get(name) ?? new Set<string>();
      namesIn.set(name, named);
      for (const other of variablesIn(val)) {
        named.add(other);
        standInValues.add(other);
      }
    }
  };
  /** The names over which `val` leads back to `name`, as `${D%/}` does in `D=${D%/}`. */
  const circleOf = (name: string, val: string): ReadonlySet<string> => {
    const from = variablesIn(val);
    if (!from.includes(name) && !standInValues.has(name)) return new Set();
    const cameFrom = new Map<string, string[]>(from.map((one) => [one, []]));
    for (const one of cameFrom.keys()) {
      for (const other of one === name ? [] : namesIn.get(one) ?? []) {
        const known = cameFrom.get(other);
        if (known) known.push(one);
        else cameFrom.set(other, [one]);
      }
    }
    const circle = new Set(cameFrom.has(name) ? [name] : []);
    for (const one of circle) for (const before of cameFrom.get(one) ?? []) circle.add(before);
    return circle;
  };
  /** A value that names its own variable takes what that one held until then. Put in as it stands, it would never come to an end. */
  const addVal = (name: string, val: string): void => {
    const circle = val.includes('$') ? circleOf(name, val) : undefined;
    if (!circle?.size) return put(name, val);
    if (map.get(name)?.length === MAX_ASSIGNED_VALUES_PER_VAR) return;
    const { values, truncated, ...unclear } = expandShellAssignedVars(val, map, '', '', circle);
    for (const one of truncated ? [] : values) put(name, one);
    if (truncated || Object.values(unclear).includes(true)) put(name, OPAQUE_ASSIGNED_VAR_MARKER);
  };
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && v.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        put(k, v);
      }
    }
  }
  for (const rawAssign of assignments) {
    const eq = rawAssign.indexOf('=');
    if (eq <= 0) continue;
    const isAppend = rawAssign[eq - 1] === '+';
    const lhs = (isAppend ? rawAssign.slice(0, eq - 1) : rawAssign.slice(0, eq)).trim();
    const bracket = lhs.indexOf('[');
    const varName = (bracket >= 0 ? lhs.slice(0, bracket) : lhs).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) continue;
    const rawRhs = rawAssign.slice(eq + 1);
    if (rawRhs.length === 0) {
      // Bare `VAR=` placeholders emitted by `for`/`select`/`read`/`printf -v`/`mapfile`/`getopts`/`${var:=...}`
      // represent dynamically populated variables, never a provably empty literal.
      addVal(varName, OPAQUE_ASSIGNED_VAR_MARKER);
      continue;
    }
    const trimmedRhs = rawRhs.trim();
    if (trimmedRhs.startsWith('(')) {
      // Compound array literal (`A=(/)`, `G=(.good)`, `A=([0]=/ "foo")`, `A+=(/)`):
      // parse element tokens into the variable's candidate value set rather than storing literal `'(/)'`,
      // and mark opaque on unclosed quotes, ANSI-C quotes, nested parens, command substitutions, or overflow.
      if (!trimmedRhs.endsWith(')')) {
        addVal(varName, OPAQUE_ASSIGNED_VAR_MARKER);
        continue;
      }
      const inner = trimmedRhs.slice(1, -1);
      let idx = 0;
      let opaqueArray = false;
      let elemCount = 0;
      const pushArrayElem = (rawElem: string): void => {
        if (!rawElem) return;
        // Strip optional associative/indexed array subscript prefix `[idx]=` / `[idx]+=`
        let elem = rawElem;
        if (elem.startsWith('[')) {
          const closeBracket = elem.indexOf(']');
          if (closeBracket > 0) {
            const afterBracket = elem.slice(closeBracket + 1);
            if (afterBracket.startsWith('+=')) elem = afterBracket.slice(2);
            else if (afterBracket.startsWith('=')) elem = afterBracket.slice(1);
          }
        }
        if (
          elem.length >= 2
          && ((elem.startsWith('"') && elem.endsWith('"')) || (elem.startsWith("'") && elem.endsWith("'")))
        ) {
          elem = elem.slice(1, -1);
        }
        elemCount += 1;
        if (elemCount > MAX_ASSIGNED_VALUES_PER_VAR) {
          opaqueArray = true;
          return;
        }
        addVal(varName, elem);
      };
      while (idx < inner.length) {
        while (idx < inner.length && /\s/.test(inner[idx]!)) idx += 1;
        if (idx >= inner.length) break;
        let tok = '';
        while (idx < inner.length && !/\s/.test(inner[idx]!)) {
          const ch = inner[idx]!;
          if (ch === '\\' && idx + 1 < inner.length) {
            tok += inner[idx + 1]!;
            idx += 2;
            continue;
          }
          if (ch === '$' && inner[idx + 1] === "'") {
            opaqueArray = true;
            idx = inner.length;
            break;
          }
          if (ch === "'" || ch === '"') {
            const quote = ch;
            idx += 1;
            let closed = false;
            while (idx < inner.length) {
              const qch = inner[idx]!;
              if (quote === '"' && qch === '\\' && idx + 1 < inner.length) {
                tok += inner[idx + 1]!;
                idx += 2;
                continue;
              }
              if (qch === quote) {
                closed = true;
                idx += 1;
                break;
              }
              tok += qch;
              idx += 1;
            }
            if (!closed) {
              opaqueArray = true;
              break;
            }
            continue;
          }
          if (ch === '(' || ch === ')' || ch === '`') {
            opaqueArray = true;
          }
          tok += ch;
          idx += 1;
        }
        if (tok.includes('$(') || tok.includes('`')) opaqueArray = true;
        pushArrayElem(tok);
      }
      if (opaqueArray) {
        addVal(varName, OPAQUE_ASSIGNED_VAR_MARKER);
      } else if (elemCount === 0) {
        addVal(varName, '');
      }
      continue;
    }
    let val = rawRhs;
    if (
      val.length >= 2
      && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (isAppend) {
      const prev = map.get(varName);
      if (prev && prev.length > 0) {
        const snapshot = [...prev];
        for (const p of snapshot) {
          addVal(varName, `${p}${val}`);
        }
        continue;
      }
    }
    addVal(varName, val);
  }
  return map;
}

/**
 * Expand tracked shell variable references (`$VAR`, `${VAR}`, `${VAR:-def}`, `${VAR%/}`,
 * `${VAR:off:len}`, `${!REF}`, `${VAR,,}`, etc.) across multiple bounded passes so dynamic
 * variable-built paths like `H="$HOME"; G=.good; V=vibes; cat "$H/$G$V/v4/config.json"`
 * resolve to concrete path candidates and unsupported/opaque expansions fail closed.
 */
const EMPTY_ASSIGNED_VAR_MAP: ReadonlyMap<string, readonly string[]> = new Map();
const POSITIONAL_OR_SPECIAL_VAR_RE = /\$(?:[0-9@*]|\{(?:[0-9]+|[@*])(?:[^}]*)\})/;

export function expandShellAssignedVars(
  raw: string,
  assignedValues: ReadonlyMap<string, readonly string[]>,
  homeDir: string,
  baseDir: string,
  /** Every other name stays as it stands. */
  only?: ReadonlySet<string>,
): {
  readonly values: readonly string[];
  readonly truncated: boolean;
  readonly hasOpaqueAssignedVar: boolean;
  readonly hasUnresolvedVar: boolean;
  readonly hasUnsupportedExpansion: boolean;
} {
  if (!raw.includes('$')) {
    return {
      values: [raw],
      truncated: false,
      hasOpaqueAssignedVar: false,
      hasUnresolvedVar: false,
      hasUnsupportedExpansion: false,
    };
  }
  let current: string[] = [raw];
  let truncated = false;
  let hasOpaqueAssignedVar = false;
  let hasUnresolvedVar = false;
  let hasUnsupportedExpansion = POSITIONAL_OR_SPECIAL_VAR_RE.test(raw);
  const bracedVarRefRe = /\$\{(!)?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(?:([:#%/+?=^,@-])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/;
  const simpleVarRefRe = /\$([A-Za-z_][A-Za-z0-9_]*)/;

  const lookupVarValues = (name: string): string[] | null => {
    const out: string[] = [];
    const push = (v: string): void => {
      if (!out.includes(v)) out.push(v);
    };
    let found = false;
    if (name === 'HOME' && homeDir) {
      found = true;
      push(homeDir);
    } else if (name === 'PWD' && baseDir) {
      found = true;
      push(baseDir);
    }
    const tracked = assignedValues.get(name);
    if (tracked && tracked.length > 0) {
      found = true;
      for (const v of tracked) {
        if (v.includes('$(') || v.includes('`')) {
          hasOpaqueAssignedVar = true;
        }
        push(v);
      }
    }
    return found ? out : null;
  };

  for (let pass = 0; pass < MAX_ASSIGNED_VAR_PASSES; pass += 1) {
    const nextSet = new Set<string>();
    let chars = 0;
    let anyChanged = false;
    for (const cand of current) {
      if (POSITIONAL_OR_SPECIAL_VAR_RE.test(cand)) {
        hasUnsupportedExpansion = true;
      }
      const hasClosingBrace = cand.includes('}');
      const varRefRe = hasClosingBrace ? bracedVarRefRe : simpleVarRefRe;
      let searchFrom = 0;
      let expandedThis = false;
      while (searchFrom < cand.length) {
        const slice = cand.slice(searchFrom);
        const m = varRefRe.exec(slice);
        if (!m) break;
        const matchStart = searchFrom + m.index;
        const matchEnd = matchStart + m[0].length;
        const isIndirect = hasClosingBrace && m[1] === '!';
        const varName = (hasClosingBrace ? (m[2] ?? m[5]) : m[1])!;
        if (only && !only.has(varName)) {
          searchFrom = matchEnd;
          continue;
        }
        const op = hasClosingBrace ? m[3] : undefined;
        const opArg = hasClosingBrace ? m[4] : undefined;
        const replacements: string[] = [];
        const pushRep = (val: string): void => {
          if (!replacements.includes(val)) replacements.push(val);
        };
        const applyParamOp = (baseVal: string): void => {
          pushRep(baseVal);
          if (op === undefined || opArg === undefined) return;
          if (op === ':' && !opArg.startsWith('-') && !opArg.startsWith('=') && !opArg.startsWith('+') && !opArg.startsWith('?')) {
            // Substring slicing `${var:offset}` or `${var:offset:length}`
            const sliceParts = opArg.split(':');
            const rawOff = sliceParts[0]?.trim() ?? '';
            const rawLen = sliceParts[1]?.trim();
            if (sliceParts.length <= 2 && /^-?\d+$/.test(rawOff) && (rawLen === undefined || /^-?\d+$/.test(rawLen))) {
              const offNum = Number.parseInt(rawOff, 10);
              const startIdx = offNum < 0 ? Math.max(0, baseVal.length + offNum) : offNum;
              if (rawLen === undefined) {
                pushRep(baseVal.slice(startIdx));
              } else {
                const lenNum = Number.parseInt(rawLen, 10);
                const endIdx = lenNum < 0 ? Math.max(startIdx, baseVal.length + lenNum) : startIdx + lenNum;
                pushRep(baseVal.slice(startIdx, endIdx));
              }
            } else {
              hasUnsupportedExpansion = true;
            }
            return;
          }
          if (op === '%') {
            const pat = opArg.startsWith('%') ? opArg.slice(1) : opArg;
            const hasMetaOrEsc = /[*?[$`\\'"]/.test(pat);
            if (hasMetaOrEsc) {
              hasUnsupportedExpansion = true;
            }
            const effPat = hasMetaOrEsc && !/[*?[$`'"]/.test(pat) ? pat.replace(/\\(.)/g, '$1') : pat;
            if (!/[*?[$`'"]/.test(pat) && effPat && baseVal.endsWith(effPat)) {
              pushRep(baseVal.slice(0, baseVal.length - effPat.length));
            }
          } else if (op === '#') {
            const pat = opArg.startsWith('#') ? opArg.slice(1) : opArg;
            const hasMetaOrEsc = /[*?[$`\\'"]/.test(pat);
            if (hasMetaOrEsc) {
              hasUnsupportedExpansion = true;
            }
            const effPat = hasMetaOrEsc && !/[*?[$`'"]/.test(pat) ? pat.replace(/\\(.)/g, '$1') : pat;
            if (!/[*?[$`'"]/.test(pat) && effPat && baseVal.startsWith(effPat)) {
              pushRep(baseVal.slice(effPat.length));
            }
          } else if (op === '/') {
            let subMode: 'first' | 'all' | 'prefix' | 'suffix' = 'first';
            let rest = opArg;
            if (opArg.startsWith('/')) {
              subMode = 'all';
              rest = opArg.slice(1);
            } else if (opArg.startsWith('#')) {
              subMode = 'prefix';
              rest = opArg.slice(1);
            } else if (opArg.startsWith('%')) {
              subMode = 'suffix';
              rest = opArg.slice(1);
            }
            // Split pattern and replacement at the first unescaped `/`.
            let slashIdx = -1;
            for (let si = 0; si < rest.length; si += 1) {
              if (rest[si] === '\\' && si + 1 < rest.length) {
                si += 1;
                continue;
              }
              if (rest[si] === '/') {
                slashIdx = si;
                break;
              }
            }
            const rawPat = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
            const rawSub = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
            const patHasGlobOrQuote = /[*?[$`'"]/.test(rawPat);
            const patHasBackslash = rawPat.includes('\\');
            const subHasUnsafe = /[$`\\'"]/.test(rawSub);
            if (patHasGlobOrQuote || patHasBackslash || subHasUnsafe) {
              hasUnsupportedExpansion = true;
            }
            if (!patHasGlobOrQuote) {
              const effPat = patHasBackslash ? rawPat.replace(/\\(.)/g, '$1') : rawPat;
              const buildReplacementCandidates = (matched: string): string[] => {
                const cands: string[] = [];
                const pushCand = (c: string): void => {
                  if (!cands.includes(c)) cands.push(c);
                };
                if (!rawSub.includes('&') && !rawSub.includes('\\')) {
                  pushCand(rawSub);
                  return cands;
                }
                if ((rawSub.split('&').length - 1) * matched.length > MAX_ASSIGNED_VAR_CHARS) {
                  hasUnsupportedExpansion = true;
                  return cands;
                }
                // Bash 5.2+ `patsub_replacement` expands unescaped `&` to the matched text and `\&` to `&`.
                let expandedAmp = '';
                let literalUnesc = '';
                for (let ri = 0; ri < rawSub.length; ri += 1) {
                  const ch = rawSub[ri]!;
                  if (ch === '\\' && ri + 1 < rawSub.length) {
                    const next = rawSub[ri + 1]!;
                    expandedAmp += next;
                    literalUnesc += next;
                    ri += 1;
                    continue;
                  }
                  if (ch === '&') {
                    expandedAmp += matched;
                    literalUnesc += '&';
                  } else {
                    expandedAmp += ch;
                    literalUnesc += ch;
                  }
                }
                pushCand(expandedAmp);
                pushCand(literalUnesc);
                return cands;
              };
              if (subMode === 'prefix') {
                if (baseVal.startsWith(effPat)) {
                  for (const repStr of buildReplacementCandidates(effPat)) {
                    pushRep(`${repStr}${baseVal.slice(effPat.length)}`);
                  }
                }
              } else if (subMode === 'suffix') {
                if (baseVal.endsWith(effPat)) {
                  for (const repStr of buildReplacementCandidates(effPat)) {
                    pushRep(`${baseVal.slice(0, baseVal.length - effPat.length)}${repStr}`);
                  }
                }
              } else if (effPat) {
                if (subMode === 'all') {
                  const around = baseVal.split(effPat);
                  for (const repStr of buildReplacementCandidates(effPat)) {
                    if (baseVal.length + (around.length - 1) * repStr.length > MAX_ASSIGNED_VAR_CHARS) hasUnsupportedExpansion = true;
                    else pushRep(around.join(repStr));
                  }
                } else if (baseVal.includes(effPat)) {
                  for (const repStr of buildReplacementCandidates(effPat)) {
                    pushRep(baseVal.replace(effPat, () => repStr));
                  }
                }
              }
            }
          } else if (op === ',') {
            if (opArg === ',' || opArg === '') {
              pushRep(opArg === ',' ? baseVal.toLowerCase() : (baseVal.length > 0 ? baseVal[0]!.toLowerCase() + baseVal.slice(1) : baseVal));
            } else {
              hasUnsupportedExpansion = true;
            }
          } else if (op === '^') {
            if (opArg === '^' || opArg === '') {
              pushRep(opArg === '^' ? baseVal.toUpperCase() : (baseVal.length > 0 ? baseVal[0]!.toUpperCase() + baseVal.slice(1) : baseVal));
            } else {
              hasUnsupportedExpansion = true;
            }
          } else if (op === '@') {
            hasUnsupportedExpansion = true;
          }
        };

        let resolvedConcrete = false;
        if (isIndirect) {
          const refTargets = lookupVarValues(varName);
          if (!refTargets || refTargets.length === 0) {
            hasUnsupportedExpansion = true;
          } else {
            for (const targetName of refTargets) {
              const trimmedTarget = targetName.trim();
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedTarget)) {
                hasUnsupportedExpansion = true;
                continue;
              }
              const targetVals = lookupVarValues(trimmedTarget);
              if (targetVals && targetVals.length > 0) {
                resolvedConcrete = true;
                for (const tv of targetVals) {
                  applyParamOp(tv);
                }
              } else {
                hasUnsupportedExpansion = true;
              }
            }
          }
        } else {
          const directVals = lookupVarValues(varName);
          if (directVals && directVals.length > 0) {
            resolvedConcrete = true;
            for (const v of directVals) {
              applyParamOp(v);
            }
          }
        }
        if ((op === ':' || op === '-' || op === '=' || op === '+') && opArg !== undefined) {
          const isFallbackOp =
            op !== ':' || opArg.startsWith('-') || opArg.startsWith('=') || opArg.startsWith('+');
          if (isFallbackOp) {
            const fallbackVal = op === ':' && (opArg.startsWith('-') || opArg.startsWith('=') || opArg.startsWith('+'))
              ? opArg.slice(1)
              : opArg;
            pushRep(fallbackVal);
            if (/[\\'"]/.test(fallbackVal)) {
              hasUnsupportedExpansion = true;
              const unquoted = fallbackVal.replace(/^["']|["']$/g, '').replace(/\\(.)/g, '$1');
              if (unquoted !== fallbackVal) pushRep(unquoted);
            }
          }
        }
        if (!resolvedConcrete) {
          hasUnresolvedVar = true;
          // In POSIX/Bash, an unset variable without a non-empty fallback expands to empty string
          // (e.g. `/dev/s${UNSET}da` -> `/dev/sda`, `.en${UNSET}v` -> `.env`). With `?` nothing is run then.
          if (!/^:?(?:[-=].|\?)/s.test(`${op ?? ''}${opArg ?? ''}`)) pushRep('');
        }
        if (replacements.length > 0) {
          const prefix = cand.slice(0, matchStart);
          const suffix = cand.slice(matchEnd);
          for (const rep of replacements) {
            if (nextSet.size >= MAX_ASSIGNED_VAR_EXPANSIONS) {
              truncated = true;
              break;
            }
            chars += prefix.length + rep.length + suffix.length;
            if (chars > MAX_ASSIGNED_VAR_CHARS) {
              truncated = true;
              nextSet.add(cand);
              break;
            }
            nextSet.add(`${prefix}${rep}${suffix}`);
          }
          expandedThis = true;
          anyChanged = true;
          break;
        }
        searchFrom = matchEnd;
      }
      if (!expandedThis) {
        if (nextSet.size < MAX_ASSIGNED_VAR_EXPANSIONS) {
          nextSet.add(cand);
        } else {
          truncated = true;
        }
      }
      if (truncated) break;
    }
    current = [...nextSet];
    if (!anyChanged || truncated) break;
    if (pass === MAX_ASSIGNED_VAR_PASSES - 1) {
      truncated = true;
    }
  }
  for (const cand of current) {
    if (!only && cand.includes('${')) {
      hasUnsupportedExpansion = true;
    }
    if (cand.includes('$(') || cand.includes('`')) {
      hasOpaqueAssignedVar = true;
    }
  }
  return { values: current, truncated, hasOpaqueAssignedVar, hasUnresolvedVar, hasUnsupportedExpansion };
}

/**
 * Shell-aware path candidate check for command args, redirections, executables, and container bind mounts.
 * Performs bounded `{a,b}` brace expansion, tracked shell variable substitution, `$HOME`/`${HOME}`/`~` expansion
 * (fail-closed on `~otheruser`), pre-resolve glob (`*`, `?`, `[`, `@(`, `+(`, `!(`) and runtime-variable
 * (`$` / backtick when `isBuilt !== false`) prefix ancestry checks, plus standard symlink-aware containment checks.
 */
export function shellPathCandidateReachesHomes(
  raw: string,
  baseDir: string,
  gvHomes: StateHomes,
  homeDir: string,
  enclosingAncestorCounts: boolean,
  isBuilt?: boolean,
  assignedValues?: ReadonlyMap<string, readonly string[]>,
  failClosedOnDynamicBase = true,
  isPlainText = false,
): boolean {
  const reaches = (path: string, isPathBuilt: boolean | undefined): boolean =>
    pathReachesHomes(path, baseDir, gvHomes, homeDir, enclosingAncestorCounts, isPathBuilt, assignedValues, failClosedOnDynamicBase, isPlainText);
  if (!reaches(raw, isBuilt)) return false;
  const isNamed = GOODVIBES_HOME_VAR_RE.test(raw) || PRODUCT_HOME_LITERAL_RE.test(maskOwnFolders(raw, gvHomes));
  if (gvHomes.unclear && !isNamed && isBuilt !== false && /[$`]/.test(raw)) {
    const values = assignedValues ?? EMPTY_ASSIGNED_VAR_MAP;
    const withoutUnknown = raw.replace(/\$(?:(\w+)|\{(\w+)\})/g, (piece) =>
      (expandShellAssignedVars(piece, values, homeDir, baseDir).hasUnresolvedVar ? 'x' : piece));
    const { values: known } = expandShellAssignedVars(withoutUnknown, values, homeDir, baseDir);
    if (!known.some((path) => reaches(path.replace(/\$\([\s\S]*\)|`[^`]*`|\$\{[^}]*\}|\$\w+/g, 'x'), false))) gvHomes.unclear.add(raw.trim());
  }
  return true;
}

function pathReachesHomes(
  raw: string,
  baseDir: string,
  gvHomes: StateHomes,
  homeDir: string,
  enclosingAncestorCounts: boolean,
  isBuilt: boolean | undefined,
  assignedValues: ReadonlyMap<string, readonly string[]> | undefined,
  failClosedOnDynamicBase: boolean,
  isPlainText: boolean,
): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (GOODVIBES_HOME_VAR_RE.test(trimmed)) return true;

  if (failClosedOnDynamicBase && isBuilt !== false && (trimmed.includes('$(') || trimmed.includes('`'))) {
    return true;
  }

  const candidateInputs: string[] = [];
  if (isBuilt !== false && trimmed.includes('$')) {
    const varExp = expandShellAssignedVars(trimmed, assignedValues ?? EMPTY_ASSIGNED_VAR_MAP, homeDir, baseDir);
    if (varExp.truncated) return true;
    if (
      varExp.hasOpaqueAssignedVar
      && (
        failClosedOnDynamicBase
        || trimmed.includes('/')
        || trimmed.includes('\\')
        || trimmed.startsWith('~')
        || HARNESS_DOT_DOT_SEGMENT_RE.test(trimmed)
      )
    ) {
      return true;
    }
    if (failClosedOnDynamicBase && varExp.hasUnsupportedExpansion) {
      return true;
    }
    const fullyResolvedConcrete =
      !varExp.hasOpaqueAssignedVar
      && !varExp.hasUnresolvedVar
      && !varExp.hasUnsupportedExpansion
      && !trimmed.includes('$(')
      && !trimmed.includes('`');
    if (!fullyResolvedConcrete) {
      candidateInputs.push(trimmed);
    }
    for (const v of varExp.values) {
      if (v && !candidateInputs.includes(v)) {
        candidateInputs.push(v);
      }
    }
  } else {
    candidateInputs.push(trimmed);
  }

  const about = { raw, baseDir, homeDir, enclosingAncestorCounts, isBuilt, failClosedOnDynamicBase, isPlainText };
  return candidateInputs.some((input) => (input.length < LONG_INPUT ? inputReachesHomes(input, gvHomes, about) : longInputReachesHomes(input, gvHomes, about)));
}

interface AboutInput {
  /** The word as it is written, which the input is a value of. */
  readonly raw: string;
  readonly baseDir: string;
  readonly homeDir: string;
  readonly enclosingAncestorCounts: boolean;
  readonly isBuilt: boolean | undefined;
  readonly failClosedOnDynamicBase: boolean;
  /** It is in quotes, so that a brace in it is a character like any other. */
  readonly isPlainText: boolean;
}

/** No path is as long, but the value of a variable can be, and it can be used again and again. */
const LONG_INPUT = 4_096;

function longInputReachesHomes(input: string, gvHomes: StateHomes, about: AboutInput): boolean {
  const known = remembered('long inputs', '', () => new WeakMap<StateHomes, Map<string, Map<string, boolean>>>());
  const ofHomes = known.get(gvHomes) ?? new Map<string, Map<string, boolean>>();
  known.set(gvHomes, ofHomes);
  const ofInput = ofHomes.get(input) ?? new Map<string, boolean>();
  ofHomes.set(input, ofInput);
  const key = JSON.stringify(about);
  const reaches = ofInput.get(key) ?? inputReachesHomes(input, gvHomes, about);
  ofInput.set(key, reaches);
  return reaches;
}

function inputReachesHomes(
  input: string, gvHomes: StateHomes, { raw, baseDir, homeDir, enclosingAncestorCounts, isBuilt, failClosedOnDynamicBase, isPlainText }: AboutInput,
): boolean {
  if (GOODVIBES_HOME_VAR_RE.test(input) || PRODUCT_HOME_LITERAL_RE.test(maskOwnFolders(input, gvHomes))) {
    return true;
  }
  const variants = expandShellBraces(input, baseDir, gvHomes, raw) ?? (isPlainText ? [input] : null);
  if (variants === null) {
    const looksPathLike =
      input.includes('/')
      || input.includes('\\')
      || input.startsWith('~')
      || input.includes('$')
      || HARNESS_DOT_DOT_SEGMENT_RE.test(input);
    return looksPathLike || pathTouchesOrContainsHome(baseDir, gvHomes, true);
  }

  for (const variant of variants) {
    const decoded = decodeFileUriStrict(variant.trim());
    if (decoded === null) return true;
    if (decoded.length === 0) continue;
    const substituted = substituteShellHomeVars(decoded, homeDir);
    if (substituted === null) return true;
    const text = expandLeadingTildeWithoutResolve(substituted, homeDir);
    if (text === null) return true;
    if (PRODUCT_HOME_LITERAL_RE.test(maskOwnFolders(text, gvHomes))) return true;

    const metaRe = isBuilt === false ? SHELL_GLOB_ONLY_RE : SHELL_GLOB_OR_VAR_RE;
    const metaMatch = metaRe.exec(text);
    if (metaMatch) {
      const rawPrefix = text.slice(0, metaMatch.index);
      const rawSuffix = text.slice(metaMatch.index);
      if (/(?:^|[/=:])~/.test(rawSuffix)) return true;
      // An unresolved variable or command substitution at index 0 can expand to any absolute or `~` path
      // outside `baseDir` (e.g. `cat "$(printf ...)"`, `cat "$UNKNOWN/v4/config.json"`).
      if (
        failClosedOnDynamicBase
        && rawPrefix.length === 0
        && (metaMatch[0] === '$' || metaMatch[0] === '`')
      ) {
        return true;
      }
      let prefixDir: string;
      let followedPrefixDir: string;
      if (rawPrefix.length === 0) {
        prefixDir = resolve(baseDir);
        followedPrefixDir = resolvePathFollowSymlinks('/', baseDir);
      } else if (rawPrefix.endsWith('/') || rawPrefix.endsWith(sep)) {
        prefixDir = resolve(baseDir, rawPrefix);
        followedPrefixDir = resolvePathFollowSymlinks(baseDir, rawPrefix);
      } else {
        prefixDir = dirname(resolve(baseDir, `${rawPrefix}x`));
        followedPrefixDir = dirname(resolvePathFollowSymlinks(baseDir, `${rawPrefix}x`));
      }
      const upCount = countGlobParentSegments(text, metaMatch.index);
      for (let step = 0; step < upCount; step += 1) {
        prefixDir = dirname(prefixDir);
        followedPrefixDir = dirname(followedPrefixDir);
      }
      const folders = [...new Set([prefixDir, followedPrefixDir])];
      if (upCount > 0 ? folders.some((folder) => pathTouchesOrContainsHome(folder, gvHomes, true)) : patternLeadsHome(text, metaMatch.index, folders, gvHomes)) {
        return true;
      }
    }

    const norm = isAbsolute(text) ? resolve(text) : resolve(baseDir, text);
    if (pathTouchesOrContainsHome(norm, gvHomes, enclosingAncestorCounts)) {
      return true;
    }
    const followed = resolvePathFollowSymlinks(baseDir, text);
    if (followed !== norm && pathTouchesOrContainsHome(followed, gvHomes, enclosingAncestorCounts)) {
      return true;
    }
  }
  return false;
}

export interface SameCommandWriteState {
  readonly writtenPaths: Set<string>;
  opaqueWrite: boolean;
}

export function createSameCommandWriteState(): SameCommandWriteState {
  return { writtenPaths: new Set<string>(), opaqueWrite: false };
}

const WRITE_REDIRECT_FD_PREFIX_RE = /^\d+>&$/;

function recordSameCommandWriteTarget(
  rawTarget: string | undefined,
  built: boolean | undefined,
  cwd: string,
  cwdOpaque: boolean | undefined,
  state: SameCommandWriteState,
  homeDir: string,
): void {
  if (!rawTarget) return;
  const trimmed = rawTarget.trim();
  if (!trimmed) return;
  if (built || cwdOpaque || SHELL_GLOB_OR_VAR_RE.test(trimmed)) {
    state.opaqueWrite = true;
    return;
  }
  const norm = normalizeCandidatePath(trimmed, cwd, homeDir);
  if (!norm) {
    state.opaqueWrite = true;
    return;
  }
  const abs = resolve(norm);
  state.writtenPaths.add(abs);
  try {
    state.writtenPaths.add(realPathOf(abs));
  } catch {
    // ignore
  }
  try {
    state.writtenPaths.add(resolvePathFollowSymlinks(cwd, trimmed));
  } catch {
    // ignore
  }
}

export function recordProgramWriteRedirects(
  prog: WalkedProgram,
  state: SameCommandWriteState,
  homeDir: string,
): void {
  for (const r of prog.redirects) {
    const op = stripRedirectFdPrefix(r.operator);
    const isFileWrite =
      op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
      || (op === '>&' && !WRITE_REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
    if (isFileWrite) {
      recordSameCommandWriteTarget(r.target.value, r.target.built, prog.cwd, prog.cwdOpaque, state, homeDir);
    }
  }
}

/**
 * Track file paths written or mutated by a walked shell program so subsequent
 * `awk -f` / `sed -f` script reads in the same command never trust stale disk content.
 * Delegates to the single canonical `collectProgramSameCommandWrites` tracker in
 * `walk-paths.ts` so the two same-command write trackers can never diverge.
 */
export function recordProgramWritesForScriptCheck(
  prog: WalkedProgram,
  state: SameCommandWriteState,
  homeDir: string,
): void {
  recordProgramWriteRedirects(prog, state, homeDir);
  const cwd = prog.cwd;
  const cwdOpaque = prog.cwdOpaque;
  const argWords: FetchArgWordLike[] = prog.args.map((val, idx) => {
    const w = prog.words[idx + 1];
    return {
      raw: w?.raw ?? val,
      value: val,
      built: w?.built,
      hasUnquotedGlob: w?.hasUnquotedGlob,
      hasUnquotedBrace: w?.hasUnquotedBrace,
    };
  });
  const resolveDirPath = (rawDir: string): string | undefined => {
    if (cwdOpaque || SHELL_GLOB_OR_VAR_RE.test(rawDir)) return undefined;
    return normalizeCandidatePath(rawDir, cwd, homeDir) ?? undefined;
  };
  const resolveDirWord = (dirWord: FetchArgWordLike | undefined): string | undefined => {
    if (!dirWord) return cwdOpaque ? undefined : cwd;
    if (dirWord.built || dirWord.hasUnquotedGlob) return undefined;
    return resolveDirPath(dirWord.value);
  };
  collectProgramSameCommandWrites(prog.program, argWords, {
    recordWord: (w) => {
      if (!w) state.opaqueWrite = true;
      else recordSameCommandWriteTarget(w.value, w.built, cwd, cwdOpaque, state, homeDir);
    },
    recordPath: (rawPath, built) => {
      recordSameCommandWriteTarget(rawPath, built, cwd, cwdOpaque, state, homeDir);
    },
    markOpaque: () => { state.opaqueWrite = true; },
    resolveDirWord,
    resolveDirPath,
    isExistingDir: isFolder,
  });
}

export function wasPathWrittenInCommand(
  resolvedPath: string,
  state: SameCommandWriteState | undefined,
): boolean {
  if (!state) return false;
  if (state.opaqueWrite) return true;
  if (state.writtenPaths.size === 0) return false;
  const abs = resolve(resolvedPath);
  if (state.writtenPaths.has(abs)) return true;
  try {
    const real = realPathOf(abs);
    if (state.writtenPaths.has(real)) return true;
  } catch {
    // ignore
  }
  return false;
}

export function normalizeCandidatePath(raw: string, baseDir: string, homeDir: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/')) return resolvePathFollowSymlinks(homeDir, trimmed.slice(2));
  if (trimmed.startsWith('~')) return null;
  if (trimmed.startsWith('$HOME/')) return resolvePathFollowSymlinks(homeDir, trimmed.slice(6));
  if (trimmed.startsWith('${HOME}/')) return resolvePathFollowSymlinks(homeDir, trimmed.slice(8));
  if (trimmed === '$HOME' || trimmed === '${HOME}') return homeDir;
  return resolvePathFollowSymlinks(baseDir, trimmed);
}

/**
 * The folders that hold GoodVibes' own state, plus those in there that belong to the agent being judged. A plain list of
 * folders is a `StateHomes` without these.
 */
export interface StateHomes extends ReadonlyArray<string> {
  /** The worktree GoodVibes made for the agent when it works in one, or the assistant's folder, as written and after following links. */
  readonly ownWorktree?: readonly [written: string, followed: string] | undefined;
  /** The folder for the temporary files of its session, likewise. */
  readonly ownTemp?: readonly [written: string, followed: string] | undefined;
  /** Collects the paths that count as leading there only because something in them isn't known before the command runs. */
  readonly unclear?: Set<string> | undefined;
  /** Collects the words with `{…}` that stand for too many paths to look at each of them, with what is said about it. */
  readonly tooMany?: Map<string, string> | undefined;
}

export const ownFolders = ({ ownWorktree, ownTemp }: StateHomes): readonly (readonly [written: string, followed: string])[] =>
  [ownWorktree, ownTemp].flatMap((own) => (own ? [own] : []));

/** From the root, without `.`, `..` or a slash too many: then a path is below another one if it begins with it. */
const isPlainPath = (path: string): boolean => sep === '/' && path.startsWith('/') && !/\/\.{0,2}(?:\/|$)/.test(path);

const isAtOrBelow = (folder: string, path: string): boolean => {
  // `relative` takes long for a long path.
  if (isPlainPath(folder) && isPlainPath(path)) return path === folder || path.startsWith(`${folder}/`);
  const rel = relative(folder, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const followedPath = (path: string): string => {
  try {
    return realPathOf(path);
  } catch {
    return path;
  }
};

/**
 * `homes` with the agent's own worktree set, when `workspaceRoot` lies in `<root>/worktrees/<name>` or in the folder of
 * the assistant for a data folder the caller named (`callerRoots`) or the v4 folder. The v3 folder's worktrees are never it. The same for the
 * temporary folder of the session, if it has one.
 */
export function stateHomesFor(
  workspaceRoot: string,
  homes: readonly string[],
  callerRoots: readonly string[],
  homeDir: string,
  sessionId = '',
): StateHomes {
  const written = resolve(workspaceRoot);
  const followed = followedPath(written);
  const v3Root = resolve(homeDir, '.goodvibes');
  const roots = [...callerRoots, join(v3Root, 'v4')];
  const temp = roots.map((root) => temporaryFolderOf(sessionId, resolve(root))).find((folder) => folder !== undefined);
  const ownTemp = temp === undefined ? undefined : [temp, followedPath(temp)] as const;
  for (const root of roots) {
    const absRoot = resolve(root);
    if (absRoot === v3Root) continue;
    const worktrees = join(absRoot, 'worktrees');
    const name = isAtOrBelow(worktrees, written) ? relative(worktrees, written).split(sep)[0] : undefined;
    const ownIn = name ? (root: string) => join(root, 'worktrees', name) : isAtOrBelow(assistantFolder(absRoot), written) ? assistantFolder : undefined;
    if (!ownIn) continue;
    const own = ownIn(absRoot);
    const ownFollowed = ownIn(followedPath(absRoot));
    if (!isAtOrBelow(ownFollowed, followed)) continue;
    return Object.assign([...homes], { ownWorktree: [own, ownFollowed] as const, ownTemp });
  }
  return ownTemp ? Object.assign([...homes], { ownTemp }) : homes;
}

/**
 * `text` with every spelling of the agent's own folders written as `/w`, so the folder around them is not read as
 * a mention. A word that climbs out with `..` is left as it is.
 */
export function maskOwnFolders(text: string, homes: StateHomes): string {
  const folders = ownFolders(homes).flat();
  if (folders.length === 0) return text;
  const home = process.env['HOME']?.trim() || homedir();
  const spellings = folders.flatMap((own) => {
    if (!own.startsWith(`${home}/`)) return [own];
    const below = own.slice(home.length);
    return [own, `~${below}`, `$HOME${below}`, `\${HOME}${below}`, `"$HOME"${below}`];
  });
  let out = text;
  for (const own of new Set(spellings)) {
    if (!out.includes(own)) continue;
    out = out.split(own).reduce((done, rest) => {
      const tail = /^[^\s"'`;|&<>()]*/.exec(rest)![0];
      const inside = (tail === '' || tail === '.' || /^[/:,]/.test(tail)) && !tail.split(/[/:,]/).includes('..');
      return `${done}${inside ? '/w' : own}${rest}`;
    });
  }
  return out;
}

/** Whether it is written as a path in one of the agent's own folders and is there after following links too. */
export const isInOwnFolder = (path: string, homes: StateHomes, followed = followedPath(path)): boolean =>
  ownFolders(homes).some((own) => own.some((folder) => isAtOrBelow(folder, path)) && isAtOrBelow(own[1], followed));

/** The one answer to whether a path is product state. A path at or in the agent's own folders is not. */
export function pathTouchesOrContainsHome(candidatePath: string, goodvibesHomes: StateHomes, checkAncestry: boolean): boolean {
  const abs = resolve(candidatePath);
  let real = abs;
  try { real = realPathOf(abs); } catch { /* keep lexical path */ }
  if (/\.gvbackup$/i.test(abs) || /\.gvbackup$/i.test(real)) return true;
  if (isInOwnFolder(abs, goodvibesHomes, real)) return false;
  // A mount written `<own worktree>:/app`: what stands behind the separator is judged by itself.
  const mounted = ownFolders(goodvibesHomes).flat().find((folder) => abs.startsWith(`${folder}:`) || abs.startsWith(`${folder},`));
  if (mounted !== undefined) {
    const rest = abs.slice(mounted.length + 1);
    return isAbsolute(rest) && pathTouchesOrContainsHome(rest, goodvibesHomes, checkAncestry);
  }
  // A link from elsewhere into one of them, such as the one in `/tmp` that programs get where the path is too long.
  const isLinkToOwn = isInOwnFolder(real, goodvibesHomes, real);
  for (const gvHome of goodvibesHomes) {
    for (const target of isLinkToOwn ? [abs] : [abs, real]) {
      if (isAtOrBelow(gvHome, target) || (checkAncestry && isAtOrBelow(target, gvHome))) return true;
    }
  }
  return false;
}

export function splitShellSegments(cmd: string): string[] {
  // Preserve `${VAR}` and brace-expansion `{a,b}` inside tokens before splitting subshell/group delimiters
  const protectedVars = cmd.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '__GV_VAR_$1__');
  const normalized = protectedVars
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`]/g, ' ; ')
    .replace(/(^|[\s;|&])\{(?=\s)/g, '$1 ; ')
    .replace(/(^|[\s;])\}(?=$|[\s;|&])/g, '$1 ; ')
    .replace(/__GV_VAR_([A-Za-z_][A-Za-z0-9_]*)__/g, '${$1}');
  return normalized
    .split(/(?:&&|\|\||[;|\r\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export const ARRAY_PATH_KEYS = new Set([
  'paths',
  'files',
  'targets',
  'read',
  'write',
  'patterns',
  'globs',
  'targetPaths',
  'target_paths',
  'directories',
  'dirs',
]);
export const DIRECTORY_GRANT_STRING_KEYS = new Set(['grantRoot', 'grant_root', 'root']);
export const DIRECTORY_GRANT_ARRAY_KEYS = new Set(['directories', 'dirs']);
export const DIRECTORY_GRANT_TOOL_NAMES = new Set(['permissions', 'external_directory']);
export const CONTENT_SEARCH_TOOL_NAMES = new Set(['grep', 'grep_search', 'ripgrep', 'rg', 'search']);
export const WORKING_DIR_KEYS = ['cwd', 'working_dir', 'workingDirectory'] as const;
export const SEARCH_ROOT_SCALAR_KEYS = new Set([
  'path',
  'cwd',
  'dir',
  'directory',
  'root',
  'search_path',
  'searchPath',
  'basePath',
  'base_path',
  'folder',
]);
export const SEARCH_ROOT_ARRAY_KEYS = new Set(['paths', 'directories', 'dirs']);

export function extractRawInputPaths(
  rawInput?: Readonly<Record<string, unknown>>,
  options?: { readonly skipPatternAsPath?: boolean | undefined },
): {
  readonly paths: string[];
  readonly directoryGrantPaths: string[];
  readonly workingDirs: readonly string[];
  readonly hasExplicitSearchRoot: boolean;
} {
  const paths: string[] = [];
  const directoryGrantPaths: string[] = [];
  const workingDirs: string[] = [];
  let hasExplicitSearchRoot = false;
  if (!rawInput) return { paths, directoryGrantPaths, workingDirs, hasExplicitSearchRoot };
  const skipPatternAsPath = options?.skipPatternAsPath === true;

  const collectWorkingDirs = (obj: Readonly<Record<string, unknown>>): void => {
    for (const key of WORKING_DIR_KEYS) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) workingDirs.push(val.trim());
    }
    if (Array.isArray(obj['commands'])) {
      for (const item of obj['commands'] as unknown[]) {
        if (isPlainRecord(item)) {
          for (const key of WORKING_DIR_KEYS) {
            const val = item[key];
            if (typeof val === 'string' && val.trim()) workingDirs.push(val.trim());
          }
        }
      }
    }
  };
  collectWorkingDirs(rawInput);
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      collectWorkingDirs(nested as Readonly<Record<string, unknown>>);
    }
  }

  walkInput(rawInput, { isTop: true, inFileSystemGrant: false, inDirectoryGrant: false }, (obj, known, into) => {
    const { isTop, inFileSystemGrant, inDirectoryGrant } = known;
    for (const [k, v] of Object.entries(obj)) {
      if (skipPatternAsPath && (k === 'pattern' || k === 'patterns')) continue;
      const kLower = k.toLowerCase();
      const childInFsGrant = inFileSystemGrant || kLower === 'filesystem';
      const isFsReadWrite = inFileSystemGrant && (k === 'read' || k === 'write');
      const isDirGrantKey = DIRECTORY_GRANT_STRING_KEYS.has(k) || DIRECTORY_GRANT_ARRAY_KEYS.has(k) || isFsReadWrite;
      const childInDirGrant = inDirectoryGrant || isDirGrantKey;
      const child = { isTop: false, inFileSystemGrant: childInFsGrant, inDirectoryGrant: childInDirGrant };

      if (typeof v === 'string' && (PRODUCT_PATH_KEYS.includes(k) || isDirGrantKey)) {
        paths.push(v);
        if (childInDirGrant) directoryGrantPaths.push(v);
        if (isTop && SEARCH_ROOT_SCALAR_KEYS.has(k) && v.trim().length > 0) hasExplicitSearchRoot = true;
      } else if (Array.isArray(v) && ARRAY_PATH_KEYS.has(k)) {
        for (const item of v) {
          if (typeof item === 'string') {
            paths.push(item);
            if (childInDirGrant) directoryGrantPaths.push(item);
            if (isTop && SEARCH_ROOT_ARRAY_KEYS.has(k) && item.trim().length > 0) hasExplicitSearchRoot = true;
          } else {
            into(item, child);
          }
        }
      } else {
        into(v, child);
      }
    }
    return undefined;
  });
  return {
    paths,
    directoryGrantPaths: [...new Set(directoryGrantPaths)],
    workingDirs: [...new Set(workingDirs)],
    hasExplicitSearchRoot,
  };
}
