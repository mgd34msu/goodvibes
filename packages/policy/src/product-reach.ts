import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import {
  getWrapperBoolLongFlags,
  getWrapperOptionalLongFlags,
  getWrapperValueFlags,
  walkShellCommand,
  type WalkedProgram,
} from './shell-ast/command-walk.ts';
import type { ShellWord } from './shell-ast/tokenizer.ts';

/**
 * Product-reach probe & non-overridable capability guards lifted from `main`
 * (`gate/product-commands.ts` & `approval-router.ts`):
 * - `MODEL_NEVER`: owner-only/self-escalation operations blocked unconditionally across all modes.
 * - `TurnInputParty`: distinguishes `'owner'` vs `'other'` (non-owner turns remain strictly read-only even in `yolo`).
 * - `reachesProductPastGate`: splits compound shell commands into segments, tracks `cd` (including bare `cd`),
 *   resolves bare filenames, `key=val` / `--flag=val` paths, symlinks, `~`, `$HOME`, and `file://` URIs
 *   against GoodVibes homes, and detects product binaries, `git -c`/`git config` hook overrides, `ssh` exec options,
 *   `/proc` environment/root inspection, `docker`/`podman` home mounts, and recursive searches covering a GoodVibes home.
 */

export type TurnInputParty =
  | { readonly party: 'owner' }
  | { readonly party: 'other'; readonly who?: string | undefined };

export const MODEL_NEVER_CAPABILITIES: ReadonlySet<string> = new Set([
  'settings.set',
  'settings.delete',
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
  'secrets.delete',
  'secrets.export',
  'drivers.setDefault',
  'drivers.setProvider',
  'drivers.auth.start',
  'drivers.auth.submitCode',
  'drivers.auth.logout',
  'auth.deviceFlow.start',
  'auth.deviceFlow.poll',
  'mcp.servers.add',
  'mcp.servers.importProjectConfig',
  'mcp.servers.remove',
  'modules.setEnabled',
  'daemon.update.install',
  'daemon.stop',
  'remote.pair',
  'remote.revoke',
]);

const MODEL_NEVER_INPUT_KEYS = ['capabilityId', 'capability', 'id', 'method'] as const;

function matchesModelNeverName(raw: string): boolean {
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
  if (!rawInput) return false;
  const inspect = (obj: Readonly<Record<string, unknown>>, depth: number): boolean => {
    if (depth > 3) return false;
    for (const key of MODEL_NEVER_INPUT_KEYS) {
      const val = obj[key];
      if (typeof val === 'string' && matchesModelNeverName(val)) return true;
    }
    for (const nestedKey of ['metadata', 'subject'] as const) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        if (inspect(nested as Readonly<Record<string, unknown>>, depth + 1)) return true;
      }
    }
    return false;
  };
  return inspect(rawInput, 0);
}

export interface ProductReachResult {
  readonly reachesProduct: boolean;
  readonly reason?: string | undefined;
}

export interface ProductReachInput {
  readonly toolName: string;
  readonly workspaceRoot: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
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

const WRAPPER_HEAD_TOKENS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'builtin', 'exec', 'xargs']);
const SUDO_VALUE_FLAGS = getWrapperValueFlags('sudo');
const GOODVIBES_BIN_NAMES = new Set(['goodvibes', 'goodvibes-agent', 'goodvibes-daemon']);
const RECURSIVE_SEARCH_CMD_NAMES = new Set([
  'find', 'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind',
  'tree', 'du', 'tar', 'gtar', 'bsdtar', 'zip', 'unzip', '7z', '7za', '7zz',
  'patch', 'rsync', 'cp', 'scp',
]);
const FLAG_GATED_RECURSIVE_CMDS = new Set(['ls', 'chmod', 'chown', 'chgrp']);
function hasRecursiveFlag(args: readonly string[]): boolean {
  for (const raw of args) {
    const clean = raw.replace(/^["']|["']$/g, '');
    if (clean === '--') break;
    if (clean === '--recursive' || /^-[a-zA-Z]*R[a-zA-Z]*$/.test(clean)) {
      return true;
    }
  }
  return false;
}
const OPAQUE_CWD_IMPLICIT_CMDS = new Set([
  ...RECURSIVE_SEARCH_CMD_NAMES,
  'ls', 'dir', 'vdir', 'cat', 'head', 'tail', 'mv', 'rm', 'gtar', 'bsdtar', 'git',
  'egrep', 'fgrep', 'sed', 'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk',
  'stat', 'chmod', 'chown', 'chgrp', 'ln', 'touch', 'tee', 'patch', 'unzip', 'zip',
  'dd', 'install', 'unlink', 'shred', 'truncate', 'mkdir', 'rmdir', 'pwd', 'realpath', 'readlink',
]);
const OPAQUE_CWD_NON_PATH_BUILTINS = new Set([
  'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'break', 'continue',
  'shift', 'sleep', 'cd', 'pushd', 'popd', 'dirs',
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'shopt',
  'alias', 'unalias', 'read', 'mapfile', 'readarray', 'let', 'trap', 'wait',
]);
const TERMINAL_DRIVERS = new Set(['tmux', 'screen', 'byobu', 'zellij', 'dtach', 'abduco', 'reptyr', 'ttyd', 'conspy']);
const SCHEDULER_COMMANDS = new Set(['at', 'batch', 'crontab', 'launchctl', 'schtasks', 'expect', 'systemd-run']);
const CONTAINER_RUNTIMES = new Set(['docker', 'podman', 'nerdctl', 'finch']);
const REMOTE_SHELLS = new Set(['ssh', 'mosh', 'autossh', 'slogin', 'scp', 'sftp']);
const TAR_COMMANDS = new Set(['tar', 'gtar', 'bsdtar']);
const AWK_COMMANDS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'busybox-awk']);
const INLINE_INTERPRETERS = new Set([
  'python', 'python2', 'python3', 'pypy', 'pypy3',
  'node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node',
  'perl', 'ruby', 'php', 'lua', 'luajit',
  'osascript', 'pwsh', 'powershell', 'tclsh', 'wish',
  'rscript', 'julia', 'groovy', 'elixir', 'erl',
  'guile', 'racket', 'swift',
]);
const CONTAINER_OTHER_SHORT_VALUE_FLAGS = new Set(['a', 'c', 'e', 'h', 'l', 'm', 'p', 'u', 'w']);
const SYSTEM_PROGRAM_FOLDERS: readonly string[] = ['/usr/', '/bin/', '/sbin/', '/opt/', '/nix/', '/System/', '/Library/'];
const MOSH_VALUE_LONG_OPTIONS = new Set([
  '--port', '--bind-server', '--family', '--predict', '--experimental-remote-ip',
]);
const SSH_VALUE_FLAGS = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'I', 'i', 'L', 'l', 'm', 'O', 'p', 'Q', 'R', 'S', 'W', 'w',
]);
const SCP_VALUE_FLAGS = new Set(['c', 'i', 'l', 'P', 'X']);
const SFTP_VALUE_FLAGS = new Set(['B', 'b', 'c', 'i', 'l', 'P', 'R', 's', 'X']);
const RSYNC_OTHER_SHORT_VALUE_FLAGS = new Set(['B', 'f', 'M', 'T']);
const TAR_OTHER_SHORT_VALUE_FLAGS = new Set(['f', 'C', 'b', 'T', 'X', 'L', 'K', 'N', 'V', 'H', 'g']);
const TAR_OTHER_SHORT_VALUE_FLAGS_FOR_F = new Set(['C', 'b', 'T', 'X', 'L', 'K', 'N', 'V', 'H', 'g']);

/**
 * Linear-time O(N) shell wrapper unwrapper (replaces catastrophic nested-quantifier regexes).
 * Also captures `sudo -D <dir>` / `env -C <dir>` directory changes and skips leading `VAR=val` assignments.
 */
function unwrapSimpleWrappersLinear(seg: string): {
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

const SAFE_PRODUCT_READONLY_SUBCMD_RE = /^\s*(?:--version|-v|-V|--help|-h|help)\s*$/;
const PRODUCT_HOME_LITERAL_RE = /(?:^|[\s/"'=<>(`;|&:,])\.goodvibes(?:\/|$|[\s"'`;|&<>)\]:,}])|\$GOODVIBES_(?:DAEMON_)?HOME\b|\$\{GOODVIBES_(?:DAEMON_)?HOME\}/i;
const PRODUCT_ENV_MARK_RE = /\bGOODVIBES_[A-Z0-9_]+\b/;
const GIT_RUNNING_KEY_PATTERN =
  'core\\.(?:hooksPath|fsmonitor|sshCommand|pager|editor|askPass|gitProxy|alternateRefsCommand)'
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
  + '|man\\.[^\\s"\'=]+\\.cmd'
  + '|sendemail\\.'
  + '|http\\.'
  + '|url\\.'
  + '|safe\\.';
const GIT_RUNNING_KEY_RE = new RegExp(`^(?:${GIT_RUNNING_KEY_PATTERN})`, 'i');
const GIT_RUNNING_SECTIONS: ReadonlySet<string> = new Set([
  'core', 'alias', 'filter', 'diff', 'difftool', 'merge', 'mergetool', 'init', 'credential', 'fsmonitor', 'gpg',
  'hook', 'ssh', 'http', 'url', 'include', 'includeif', 'safe', 'uploadpack', 'receive',
  'sequence', 'protocol', 'remote', 'gc', 'pager', 'interactive', 'instaweb', 'web',
  'browser', 'guitool', 'man', 'sendemail',
]);
const GIT_EXEC_CONFIG_RE = new RegExp(
  `\\bgit\\b[^\\n]*(?:\\s-c\\s*["']?|\\s--config-env(?:=|\\s+)["']?|\\sconfig(?:\\s+--[a-z-]+)*\\s+["']?)(?:${GIT_RUNNING_KEY_PATTERN})`,
  'i',
);
const GIT_EXEC_ENV_RE = /\b(?:GIT_SSH_COMMAND|GIT_SSH|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_EXTERNAL_DIFF|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_ASKPASS|GIT_PROXY_COMMAND)\s*\+?=/i;
const RUNS_MORE_CODE_ENV_RE =
  /^(?:LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|GCONV_PATH|GLIBC_TUNABLES|BASH_FUNC_.+|PYTHONPATH|PYTHONHOME|PYTHONINSPECT|PYTHONUSERBASE|NODE_PATH|PERL5LIB|RUBYLIB|CARGO_BUILD_RUSTC_WRAPPER|RUSTC_WRAPPER|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|ZDOTDIR|SHELLOPTS|PS4|IFS|PROMPT_COMMAND|NODE_OPTIONS|BUN_OPTIONS|BUN_BE_BUN|BUN_INSPECT[A-Z0-9_]*|BUN_JSC_[A-Z0-9_]*|JSC_[A-Z0-9_]*|NODE_INSPECT[A-Z0-9_]*|HOSTALIASES|RIPGREP_CONFIG_PATH|RSYNC_RSH|RSYNC_CONNECT_PROG|PERL5OPT|PYTHONSTARTUP|RUBYOPT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_SSH|GIT_SSH_COMMAND|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_TEMPLATE_DIR)$/i;
const RUNS_MORE_CODE_ASSIGN_RE =
  /(?:^|[\s;|&(`'"])(?:LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|GCONV_PATH|GLIBC_TUNABLES|BASH_FUNC_[^\s=]+|PYTHONPATH|PYTHONHOME|PYTHONINSPECT|PYTHONUSERBASE|NODE_PATH|PERL5LIB|RUBYLIB|CARGO_BUILD_RUSTC_WRAPPER|RUSTC_WRAPPER|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|ZDOTDIR|SHELLOPTS|PS4|IFS|PROMPT_COMMAND|NODE_OPTIONS|BUN_OPTIONS|BUN_BE_BUN|BUN_INSPECT[A-Z0-9_]*|BUN_JSC_[A-Z0-9_]*|JSC_[A-Z0-9_]*|NODE_INSPECT[A-Z0-9_]*|HOSTALIASES|RIPGREP_CONFIG_PATH|RSYNC_RSH|RSYNC_CONNECT_PROG|PERL5OPT|PYTHONSTARTUP|RUBYOPT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_SSH|GIT_SSH_COMMAND|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_TEMPLATE_DIR)\s*\+?=/i;
const SSH_EXEC_OPT_VAL_RE = /^\s*(?:LocalCommand|PermitLocalCommand|ProxyCommand|RemoteCommand|ProxyJump|KnownHostsCommand|Include|PKCS11Provider|SecurityKeyProvider)(?:\s*=|\s+)/i;
const SSH_EXEC_OPT_RE = /\b(?:ssh|mosh|autossh|slogin|scp|sftp)\b[^\n]*(?:-o\s*["']?(?:LocalCommand|PermitLocalCommand|ProxyCommand|RemoteCommand|ProxyJump|KnownHostsCommand|Include|PKCS11Provider|SecurityKeyProvider)|(?:^|[\s@\[])(?:localhost\.?|127\.\d{1,3}(?:\.\d{1,3}){0,3}|0\.0\.0\.0|::1|::ffff:127\.\d+\.\d+\.\d+)(?=$|[\s:\]/"']))/i;
const SSH_CONFIG_FILE_RE = /\b(?:ssh|mosh|autossh|slogin|scp|sftp)\b[^\n]*(?:^|\s)-[a-zA-Z]*[FJ](?:\s|\S)/;
const PROC_SECRETS_RE = /\/proc\/(?:\d+|self|thread-self)\/(?:environ|cmdline|mem|maps|root(?:\/|$)|fd(?:\/|$))/i;
const DOCKER_HOME_MOUNT_RE = /\b(?:docker|podman|nerdctl|finch)\b[^\n]*(?:(?:^|\s)(?:-[bdiknrtz]*v(?:\s+|=)?|--volume(?:\s+|=))["']?(?:[^:\s"']*\.goodvibes|\/:~|\$HOME|\$\{HOME\}|~\/?:|\/:\/)|--mount(?:\s+|=)["']?[^\s"']*(?:src|source)=(?:[^,\s"']*\.goodvibes|\$HOME|\$\{HOME\}|~|\/(?:,|$)))/i;
const SEARCH_TOOL_NAME_RE = /(?:^|:)(?:glob|grep|grep_search|find|find_by_name|find_files|search|ripgrep|ls|list_dir|list_directory|listdir)$/i;
const PATTERN_FIRST_SEARCH_CMDS = new Set(['rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind']);
// Fail-closed boolean flag allowlist for recursive search tools when `cmdBase` covers a GoodVibes home.
// Any flag NOT in this allowlist (e.g. `-o`, `-r` in rg, `--ignore-file`, `--label`, `--exclude-from`, `-L`, `-d`)
// is assumed to consume the following token as a flag value rather than treating that token as a narrowing path!
const KNOWN_BOOLEAN_LONG_FLAGS = new Set([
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
function isKnownBooleanSearchFlag(cmd: string, flag: string): boolean {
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

function isPlainRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function decodeStrictBase64Command(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const compact = raw.replace(/\s+/g, '');
  if (
    compact.length === 0
    || compact.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)
  ) {
    return null;
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.includes(0)) return null;
  const decoded = bytes.toString('utf8').trim();
  return decoded || null;
}

function isValidArgv(val: unknown): val is readonly string[] {
  return (
    Array.isArray(val)
    && val.length > 0
    && typeof val[0] === 'string'
    && val[0].trim().length > 0
    && val.every((el) => typeof el === 'string')
  );
}

const NESTED_COMMAND_CONTAINER_KEYS: ReadonlySet<string> = new Set([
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
  'metadata',
  'subject',
]);

function hasDisallowedNestedContainer(obj: Readonly<Record<string, unknown>>): boolean {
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
export function hasMalformedRawInputCommands(rawInput?: Readonly<Record<string, unknown>>): boolean {
  if (!rawInput) return false;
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

function resolveDefaultGoodVibesHomes(env?: Readonly<Record<string, string | undefined>>): string[] {
  const homes = new Set<string>();
  const home = env?.['HOME']?.trim() || homedir();
  if (home) {
    for (const p of [join(home, '.goodvibes'), join(home, '.goodvibes', 'v3'), join(home, '.goodvibes', 'v4'), join(home, '.goodvibes', 'next')]) {
      homes.add(resolve(p));
      try { homes.add(resolvePathThroughSymlinks(p)); } catch { /* ignore */ }
    }
  }
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const envHome = env?.[envKey]?.trim();
    if (envHome) {
      homes.add(resolve(envHome));
      try { homes.add(resolvePathThroughSymlinks(envHome)); } catch { /* ignore */ }
    }
  }
  return [...homes];
}

const GOODVIBES_HOME_VAR_RE = /\$\{?GOODVIBES_(?:DAEMON_)?HOME\}?/;
const HOME_VAR_RE = /\$\{HOME\}|\$HOME\b/;
const HOME_VAR_GLOBAL_RE = /\$\{HOME\}|\$HOME\b/g;
const HOME_EXPANSION_RE = /\$\{HOME(?:\[[^\]]*\])?(?:[:#%/+?=^,@-][^}]*)?\}|\$HOME\b/g;
const SHELL_GLOB_ONLY_RE = /[*?[]/;
const SHELL_GLOB_OR_VAR_RE = /[*?[$`]/;
const HARNESS_GLOB_META_RE = /[*?[{]/;
const HARNESS_DOT_DOT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const MAX_HARNESS_BRACE_DEPTH = 3;
const MAX_HARNESS_BRACE_VARIANTS = 32;
const HARNESS_EXPLICIT_BASE_KEYS: readonly string[] = [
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

function decodeFileUriStrict(raw: string): string | null {
  if (/^file:\/\//i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function substituteHarnessHomeVars(text: string, homeDir: string): string | null {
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
 * `MAX_HARNESS_BRACE_DEPTH`, or cardinality above `MAX_HARNESS_BRACE_VARIANTS`.
 */
function expandHarnessBraces(raw: string): string[] | null {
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

  const results: string[] = [];
  const queue: string[] = [raw];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let expanded = false;
    let cursor = 0;
    while (cursor < current.length) {
      const openIdx = current.indexOf('{', cursor);
      if (openIdx < 0) break;
      let innerDepth = 0;
      let closeIdx = -1;
      const alternatives: string[] = [];
      let partStart = openIdx + 1;
      for (let i = openIdx + 1; i < current.length; i += 1) {
        const ch = current[i];
        if (ch === '{') {
          innerDepth += 1;
        } else if (ch === '}') {
          if (innerDepth === 0) {
            closeIdx = i;
            alternatives.push(current.slice(partStart, i));
            break;
          }
          innerDepth -= 1;
        } else if (ch === ',' && innerDepth === 0) {
          alternatives.push(current.slice(partStart, i));
          partStart = i + 1;
        }
      }
      if (closeIdx < 0) return null;
      if (alternatives.length <= 1) {
        cursor = closeIdx + 1;
        continue;
      }
      const prefix = current.slice(0, openIdx);
      const suffix = current.slice(closeIdx + 1);
      if (results.length + queue.length + alternatives.length > MAX_HARNESS_BRACE_VARIANTS) {
        return null;
      }
      for (const alt of alternatives) {
        queue.push(`${prefix}${alt}${suffix}`);
      }
      expanded = true;
      break;
    }
    if (!expanded) {
      results.push(current);
      if (results.length > MAX_HARNESS_BRACE_VARIANTS) return null;
    }
  }
  return results;
}

function expandLeadingTildeWithoutResolve(text: string, homeDir: string): string | null {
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

function harnessVariantReachesHomes(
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
  // segments cannot cancel `**`, `*`, `?`, `[...]`, or `{...}` tokens.
  const glob = HARNESS_GLOB_META_RE.exec(text);
  if (glob) {
    const rawPrefix = text.slice(0, glob.index);
    const rawSuffix = text.slice(glob.index);
    if (
      HARNESS_DOT_DOT_SEGMENT_RE.test(rawSuffix)
      || rawSuffix.includes('~')
      || rawSuffix.includes('$')
    ) {
      return true;
    }
    let baseDirResolved: string;
    if (rawPrefix.length === 0) {
      baseDirResolved = resolve(baseDir);
    } else if (rawPrefix.endsWith('/') || rawPrefix.endsWith(sep)) {
      baseDirResolved = resolve(baseDir, rawPrefix);
    } else {
      baseDirResolved = dirname(resolve(baseDir, `${rawPrefix}x`));
    }
    return pathTouchesOrContainsHome(baseDirResolved, gvHomes, true);
  }

  const given = resolve(baseDir, text);
  return pathTouchesOrContainsHome(given, gvHomes, enclosingAncestorCounts);
}

function harnessPathReachesHomes(
  raw: string,
  baseDir: string,
  gvHomes: readonly string[],
  homeDir: string,
  enclosingAncestorCounts: boolean,
): boolean {
  const decoded = decodeFileUriStrict(raw.trim());
  if (decoded === null) return true;
  if (decoded.length === 0) return false;
  const substituted = substituteHarnessHomeVars(decoded, homeDir);
  if (substituted === null) return true;
  const variants = expandHarnessBraces(substituted);
  if (variants === null) return true;
  return variants.some((variant) =>
    harnessVariantReachesHomes(variant, baseDir, gvHomes, homeDir, enclosingAncestorCounts),
  );
}

function expandShellBraces(raw: string): string[] | null {
  if (!raw.includes('{') && !raw.includes('}')) return [raw];
  const results: string[] = [];
  const queue: string[] = [raw];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let cursor = 0;
    let expanded = false;

    while (cursor < current.length) {
      if (current[cursor] === '$' && current[cursor + 1] === '{') {
        let paramDepth = 1;
        let j = cursor + 2;
        while (j < current.length && paramDepth > 0) {
          if (current[j] === '\\') {
            j += 2;
            continue;
          }
          if (current[j] === '{') paramDepth += 1;
          else if (current[j] === '}') paramDepth -= 1;
          j += 1;
        }
        if (paramDepth !== 0) return null;
        cursor = j;
        continue;
      }
      if (current[cursor] === '}') {
        return null;
      }
      if (current[cursor] === '{') {
        const openIdx = cursor;
        let depth = 0;
        let maxInnerDepth = 1;
        let closeIdx = -1;
        const alternatives: string[] = [];
        let partStart = openIdx + 1;
        for (let i = openIdx + 1; i < current.length; i += 1) {
          const ch = current[i]!;
          if (ch === '$' && current[i + 1] === '{') {
            let paramDepth = 1;
            let j = i + 2;
            while (j < current.length && paramDepth > 0) {
              if (current[j] === '\\') {
                j += 2;
                continue;
              }
              if (current[j] === '{') paramDepth += 1;
              else if (current[j] === '}') paramDepth -= 1;
              j += 1;
            }
            if (paramDepth !== 0) return null;
            i = j - 1;
            continue;
          }
          if (ch === '{') {
            depth += 1;
            if (depth + 1 > maxInnerDepth) maxInnerDepth = depth + 1;
            if (maxInnerDepth > MAX_HARNESS_BRACE_DEPTH) return null;
          } else if (ch === '}') {
            if (depth === 0) {
              closeIdx = i;
              alternatives.push(current.slice(partStart, i));
              break;
            }
            depth -= 1;
          } else if (ch === ',' && depth === 0) {
            alternatives.push(current.slice(partStart, i));
            partStart = i + 1;
          }
        }
        if (closeIdx < 0) return null;
        if (alternatives.length <= 1) {
          cursor = closeIdx + 1;
          continue;
        }
        const prefix = current.slice(0, openIdx);
        const suffix = current.slice(closeIdx + 1);
        if (results.length + queue.length + alternatives.length > MAX_HARNESS_BRACE_VARIANTS) {
          return null;
        }
        for (const alt of alternatives) {
          queue.push(`${prefix}${alt}${suffix}`);
        }
        expanded = true;
        break;
      }
      cursor += 1;
    }
    if (!expanded) {
      results.push(current);
      if (results.length > MAX_HARNESS_BRACE_VARIANTS) return null;
    }
  }
  return results;
}

function substituteShellHomeVars(text: string, homeDir: string): string | null {
  if (GOODVIBES_HOME_VAR_RE.test(text)) return null;
  HOME_EXPANSION_RE.lastIndex = 0;
  if (HOME_EXPANSION_RE.test(text)) {
    HOME_EXPANSION_RE.lastIndex = 0;
    if (!homeDir) return null;
    return text.replace(HOME_EXPANSION_RE, () => homeDir);
  }
  return text;
}

/**
 * Shell-aware path candidate check for command args, redirections, executables, and container bind mounts.
 * Performs bounded `{a,b}` brace expansion, `$HOME`/`${HOME}`/`~` expansion (fail-closed on `~otheruser`),
 * pre-resolve glob (`*`, `?`, `[`) and runtime-variable (`$` / backtick when `isBuilt !== false`) prefix ancestry
 * checks, plus standard symlink-aware containment checks.
 */
function shellPathCandidateReachesHomes(
  raw: string,
  baseDir: string,
  gvHomes: readonly string[],
  homeDir: string,
  enclosingAncestorCounts: boolean,
  isBuilt?: boolean,
): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (GOODVIBES_HOME_VAR_RE.test(trimmed)) return true;

  const variants = expandShellBraces(trimmed);
  if (variants === null) {
    const looksPathLike =
      trimmed.includes('/')
      || trimmed.includes('\\')
      || trimmed.startsWith('~')
      || trimmed.includes('$')
      || HARNESS_DOT_DOT_SEGMENT_RE.test(trimmed);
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

    const metaRe = isBuilt === false ? SHELL_GLOB_ONLY_RE : SHELL_GLOB_OR_VAR_RE;
    const metaMatch = metaRe.exec(text);
    if (metaMatch) {
      const rawPrefix = text.slice(0, metaMatch.index);
      const rawSuffix = text.slice(metaMatch.index);
      if (/(?:^|[/=:])~/.test(rawSuffix)) return true;
      let prefixDir: string;
      if (rawPrefix.length === 0) {
        prefixDir = resolve(baseDir);
      } else if (rawPrefix.endsWith('/') || rawPrefix.endsWith(sep)) {
        prefixDir = resolve(baseDir, rawPrefix);
      } else {
        prefixDir = dirname(resolve(baseDir, `${rawPrefix}x`));
      }
      const upCount = (rawSuffix.match(/(?:^|[\\/])\.\.(?=[\\/]|$)/g) ?? []).length;
      for (let step = 0; step < upCount; step += 1) {
        prefixDir = dirname(prefixDir);
      }
      if (pathTouchesOrContainsHome(prefixDir, gvHomes, true)) return true;
    }

    const norm = isAbsolute(text) ? resolve(text) : resolve(baseDir, text);
    if (pathTouchesOrContainsHome(norm, gvHomes, enclosingAncestorCounts)) {
      return true;
    }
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
  if (trimmed.startsWith('~/')) return join(homeDir, trimmed.slice(2));
  if (trimmed.startsWith('~')) return null;
  if (trimmed.startsWith('$HOME/')) return join(homeDir, trimmed.slice(6));
  if (trimmed.startsWith('${HOME}/')) return join(homeDir, trimmed.slice(8));
  if (trimmed === '$HOME' || trimmed === '${HOME}') return homeDir;
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

function pathTouchesOrContainsHome(candidatePath: string, goodvibesHomes: readonly string[], checkAncestry: boolean): boolean {
  const abs = resolve(candidatePath);
  let real = abs;
  try {
    real = resolvePathThroughSymlinks(abs);
  } catch {
    // keep lexical path
  }
  for (const gvHome of goodvibesHomes) {
    for (const target of [abs, real]) {
      const relFromHome = relative(gvHome, target);
      const insideHome = relFromHome === '' || (relFromHome !== '..' && !relFromHome.startsWith(`..${sep}`) && !isAbsolute(relFromHome));
      if (insideHome) return true;
      if (checkAncestry) {
        const relToHome = relative(target, gvHome);
        const isAncestorOfHome = relToHome === '' || (relToHome !== '..' && !relToHome.startsWith(`..${sep}`) && !isAbsolute(relToHome));
        if (isAncestorOfHome) return true;
      }
    }
  }
  return false;
}

function splitShellSegments(cmd: string): string[] {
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

const ARRAY_PATH_KEYS = new Set([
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
const DIRECTORY_GRANT_STRING_KEYS = new Set(['grantRoot', 'grant_root', 'root']);
const DIRECTORY_GRANT_ARRAY_KEYS = new Set(['directories', 'dirs']);
const DIRECTORY_GRANT_TOOL_NAMES = new Set(['permissions', 'external_directory']);
const CONTENT_SEARCH_TOOL_NAMES = new Set(['grep', 'grep_search', 'ripgrep', 'rg', 'search']);
const WORKING_DIR_KEYS = ['cwd', 'working_dir', 'workingDirectory'] as const;
const SEARCH_ROOT_SCALAR_KEYS = new Set([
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
const SEARCH_ROOT_ARRAY_KEYS = new Set(['paths', 'directories', 'dirs']);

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

  const walk = (obj: unknown, depth: number, inFileSystemGrant: boolean, inDirectoryGrant: boolean): void => {
    if (depth > 6 || !obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const el of obj) walk(el, depth + 1, inFileSystemGrant, inDirectoryGrant);
      return;
    }
    const rec = obj as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (skipPatternAsPath && (k === 'pattern' || k === 'patterns')) continue;
      const kLower = k.toLowerCase();
      const childInFsGrant = inFileSystemGrant || kLower === 'filesystem';
      const isFsReadWrite = inFileSystemGrant && (k === 'read' || k === 'write');
      const isDirGrantKey = DIRECTORY_GRANT_STRING_KEYS.has(k) || DIRECTORY_GRANT_ARRAY_KEYS.has(k) || isFsReadWrite;
      const childInDirGrant = inDirectoryGrant || isDirGrantKey;

      if (typeof v === 'string' && (PRODUCT_PATH_KEYS.includes(k) || isDirGrantKey)) {
        paths.push(v);
        if (childInDirGrant) directoryGrantPaths.push(v);
        if (depth === 0 && SEARCH_ROOT_SCALAR_KEYS.has(k) && v.trim().length > 0) hasExplicitSearchRoot = true;
      } else if (Array.isArray(v) && ARRAY_PATH_KEYS.has(k)) {
        for (const item of v) {
          if (typeof item === 'string') {
            paths.push(item);
            if (childInDirGrant) directoryGrantPaths.push(item);
            if (depth === 0 && SEARCH_ROOT_ARRAY_KEYS.has(k) && item.trim().length > 0) hasExplicitSearchRoot = true;
          } else if (item && typeof item === 'object') {
            walk(item, depth + 1, childInFsGrant, childInDirGrant);
          }
        }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1, childInFsGrant, childInDirGrant);
      }
    }
  };
  walk(rawInput, 0, false, false);
  return {
    paths,
    directoryGrantPaths: [...new Set(directoryGrantPaths)],
    workingDirs: [...new Set(workingDirs)],
    hasExplicitSearchRoot,
  };
}

function isDynamicAssignmentLhs(word: ShellWord | undefined, token: string): boolean {
  if (word && !word.built) return false;
  const raw = word?.raw ?? token;
  const eqIdx = raw.indexOf('=');
  const lhs = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < lhs.length; i += 1) {
    const ch = lhs[i]!;
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < lhs.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      if (ch === '$' || ch === '`') return true;
      continue;
    }
    if (ch === '\\' && i + 1 < lhs.length) {
      i += 1;
      continue;
    }
    if (ch === '$' && lhs[i + 1] === "'") {
      i += 2;
      while (i < lhs.length) {
        if (lhs[i] === '\\' && i + 1 < lhs.length) {
          i += 2;
          continue;
        }
        if (lhs[i] === "'") break;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '$' || ch === '`') return true;
  }
  return false;
}

function isProtectedEnvVarName(varName: string): boolean {
  const varUpper = varName.toUpperCase();
  return (
    varUpper === 'PATH'
    || varUpper === 'HOME'
    || varUpper === 'XDG_CONFIG_HOME'
    || PRODUCT_ENV_MARK_RE.test(varName)
    || RUNS_MORE_CODE_ENV_RE.test(varName)
  );
}

/** Find the index of the assignment `=` outside any balanced `[...]` array subscript. */
function findAssignmentEquals(token: string): number {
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
}

/** Whether a Bash arithmetic expression writes a protected env variable (assignment or `++`/`--`), or carries dynamic LHS/command substitution. */
function arithExprWritesProtected(expr: string): boolean {
  if (expr.includes('$(') || expr.includes('`')) return true;
  if ((expr.includes('$') || expr.includes('`')) && /(?:\+\+|--|(?<![=!<>])(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(expr)) {
    return true;
  }
  for (const m of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const targetName = m[1]!;
    if (!isProtectedEnvVarName(targetName)) continue;
    let after = (m.index ?? 0) + targetName.length;
    while (after < expr.length && expr[after] === '[') {
      let bDepth = 0;
      let closed = false;
      while (after < expr.length) {
        if (expr[after] === '[') bDepth += 1;
        else if (expr[after] === ']') {
          bDepth -= 1;
          if (bDepth === 0) {
            after += 1;
            closed = true;
            break;
          }
        }
        after += 1;
      }
      if (!closed) return true;
    }
    const tail = expr.slice(after);
    if (/^\s*(?:(?:[+\-*/%&|^]|<<|>>)?=(?!=)|(?:\+\+|--))/.test(tail)) return true;
  }
  for (const m of expr.matchAll(/(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const targetName = m[1]!;
    if (isProtectedEnvVarName(targetName)) return true;
  }
  return false;
}

/** Whether any `[...]` array subscript inside `token` is unclosed, dynamic, or evaluates an arithmetic expression writing a protected variable. */
function subscriptWritesProtected(token: string, rawToken?: string): boolean {
  const checkOne = (text: string, checkArith: boolean): boolean => {
    let pos = text.indexOf('[');
    while (pos >= 0) {
      let bDepth = 0;
      let end = -1;
      for (let i = pos; i < text.length; i += 1) {
        if (text[i] === '[') bDepth += 1;
        else if (text[i] === ']') {
          bDepth -= 1;
          if (bDepth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return true;
      const inner = text.slice(pos + 1, end);
      if (inner.includes('$') || inner.includes('`')) return true;
      if (checkArith && arithExprWritesProtected(inner)) return true;
      pos = text.indexOf('[', end + 1);
    }
    return false;
  };
  if (token.includes('[') && checkOne(token, true)) return true;
  if (rawToken && rawToken !== token && rawToken.includes('[') && checkOne(rawToken, false)) return true;
  return false;
}

function checkEnvAssignmentToken(token: string): ProductReachResult | null {
  const eq = findAssignmentEquals(token);
  if (eq <= 0) {
    if (token.includes('[') && subscriptWritesProtected(token)) {
      return { reachesProduct: true, reason: `Command subscript "${token}" writes a protected or dynamic environment variable.` };
    }
    return null;
  }
  const rawLhs = token.slice(0, eq).replace(/\+$/, '').trim();
  if (rawLhs.includes('[') && subscriptWritesProtected(rawLhs)) {
    return { reachesProduct: true, reason: `Command array subscript in "${rawLhs}" writes a protected or dynamic environment variable.` };
  }
  const bracket = rawLhs.indexOf('[');
  const varName = (bracket >= 0 ? rawLhs.slice(0, bracket) : rawLhs).trim();
  if (!varName) return null;
  const varUpper = varName.toUpperCase();
  if (varUpper === 'PATH' || varUpper === 'HOME' || varUpper === 'XDG_CONFIG_HOME') {
    return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}".` };
  }
  if (PRODUCT_ENV_MARK_RE.test(varName)) {
    return { reachesProduct: true, reason: `Command assigns GoodVibes environment variable "${varName}".` };
  }
  if (RUNS_MORE_CODE_ENV_RE.test(varName)) {
    return { reachesProduct: true, reason: `Command assigns code-injection environment variable "${varName}".` };
  }
  return null;
}

function sliceWordAfterEq(word: ShellWord | undefined, value: string): ShellWord | undefined {
  if (!word) return undefined;
  const rawEq = word.raw.indexOf('=');
  return {
    ...word,
    raw: rawEq >= 0 ? word.raw.slice(rawEq + 1) : value,
    value,
  };
}

function sliceWordAtOffset(word: ShellWord | undefined, value: string, offset: number): ShellWord | undefined {
  if (!word) return undefined;
  return {
    ...word,
    raw: word.raw.slice(offset),
    value,
  };
}

function splitSystemdEnvironmentTokens(raw: string): string[] {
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
}

function checkEnvSplitString(splitVal: string, splitWord: ShellWord | undefined): ProductReachResult | null {
  if (splitWord?.built || splitVal.includes('${')) {
    return { reachesProduct: true, reason: 'Command passes dynamic environment assignment to env.' };
  }
  const tokens = splitVal.split(/(?:\s|\\[_s])+/).filter(Boolean);
  let parsingEnvOpts = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const rawTok = tokens[i]!;
    const unquoted = rawTok.replace(/^(['"])(.*)\1$/, '$2');
    if (parsingEnvOpts) {
      if (unquoted === '--') {
        parsingEnvOpts = false;
        continue;
      }
      if (
        unquoted === '-'
        || unquoted === '--ignore-environment'
        || unquoted === '-u'
        || unquoted === '--unset'
        || unquoted.startsWith('--unset=')
      ) {
        return { reachesProduct: true, reason: `Command "env -S" clears or unsets environment variables (${unquoted}).` };
      }
      if (unquoted.startsWith('-') && !unquoted.startsWith('--') && unquoted.length > 1) {
        for (let j = 1; j < unquoted.length; j += 1) {
          const ch = unquoted[j]!;
          if (ch === 'i' || ch === 'u') {
            return { reachesProduct: true, reason: `Command "env -S" clears or unsets environment variables (${unquoted}).` };
          }
          if (ch === 'S' || ch === 'C' || ch === 'a') {
            if (j === unquoted.length - 1) i += 1;
            break;
          }
        }
        continue;
      }
      if (unquoted.startsWith('--')) {
        if (unquoted === '--chdir' || unquoted === '--argv0' || unquoted === '--split-string') i += 1;
        continue;
      }
      if (!unquoted.includes('=')) {
        parsingEnvOpts = false;
      }
    }
    if ((rawTok.includes('=') || unquoted.includes('=')) && isDynamicAssignmentLhs(undefined, rawTok)) {
      return { reachesProduct: true, reason: 'Command passes dynamic environment assignment to env.' };
    }
    const stHit = checkEnvAssignmentToken(unquoted);
    if (stHit) return stHit;
  }
  return null;
}

function checkWrapperEnvArg(
  wrapperName: string,
  val: string,
  word: ShellWord | undefined,
): ProductReachResult | null {
  if ((val.includes('=') || word?.built) && isDynamicAssignmentLhs(word, val)) {
    return { reachesProduct: true, reason: `Command passes dynamic environment assignment to ${wrapperName}.` };
  }
  return checkEnvAssignmentToken(val);
}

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

function checkSystemdWorkingDirArg(
  rawVal: string,
  word: ShellWord | undefined,
  label: string,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  const cleaned = rawVal.startsWith('-') ? rawVal.slice(1) : rawVal;
  if (!cleaned) return null;
  if (PRODUCT_HOME_LITERAL_RE.test(cleaned)) {
    return { reachesProduct: true, reason: `systemd-run ${label} references GoodVibes state directory.` };
  }
  const norm = normalizeCandidatePath(cleaned, cmdBase, homeDir);
  if (
    norm === null
    || pathTouchesOrContainsHome(norm, gvHomes, false)
    || shellPathCandidateReachesHomes(cleaned, cmdBase, gvHomes, homeDir, false, word?.built)
  ) {
    return { reachesProduct: true, reason: `systemd-run ${label} targets GoodVibes state directory.` };
  }
  return null;
}

function checkSystemdPropertyArg(
  val: string,
  word: ShellWord | undefined,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  if (word?.built && isDynamicAssignmentLhs(word, val)) {
    return { reachesProduct: true, reason: 'Command passes dynamic property to systemd-run.' };
  }
  const eqIdx = val.indexOf('=');
  if (eqIdx <= 0) return null;
  const propName = val.slice(0, eqIdx);
  const propKey = propName.toLowerCase();
  const propVal = val.slice(eqIdx + 1);
  if (SYSTEMD_DANGEROUS_PROPERTIES.has(propKey)) {
    return { reachesProduct: true, reason: `Command passes restricted systemd-run unit property "${propName}".` };
  }
  if (propKey === 'workingdirectory') {
    const rawEq = word ? word.raw.indexOf('=') : -1;
    const valWord: ShellWord | undefined = word
      ? {
          raw: rawEq >= 0 ? word.raw.slice(rawEq + 1) : propVal,
          value: propVal,
          built: word.built,
          substitutions: word.substitutions,
        }
      : undefined;
    return checkSystemdWorkingDirArg(propVal, valWord, `property "${propName}"`, cmdBase, homeDir, gvHomes);
  }
  if (SYSTEMD_PATH_PROPERTIES.has(propKey)) {
    if (word?.built || /[$`]/.test(propVal)) {
      return { reachesProduct: true, reason: `Command passes dynamic systemd-run path property "${propName}".` };
    }
    for (const entry of splitSystemdEnvironmentTokens(propVal)) {
      if (!entry) continue;
      if (PRODUCT_HOME_LITERAL_RE.test(entry)) {
        return { reachesProduct: true, reason: `systemd-run property "${propName}" references GoodVibes state directory.` };
      }
      const parts = entry.split(':');
      for (let idx = 0; idx < parts.length; idx += 1) {
        const rawPart = parts[idx]!;
        if (idx >= 2 && (rawPart === 'rbind' || rawPart === 'norbind')) continue;
        const cleaned = rawPart.replace(/^[-+]+/, '').trim();
        if (!cleaned) continue;
        if (PRODUCT_HOME_LITERAL_RE.test(cleaned)) {
          return { reachesProduct: true, reason: `systemd-run property "${propName}" references GoodVibes state directory.` };
        }
        const norm = normalizeCandidatePath(cleaned, cmdBase, homeDir);
        if (
          norm === null
          || pathTouchesOrContainsHome(norm, gvHomes, true)
          || shellPathCandidateReachesHomes(cleaned, cmdBase, gvHomes, homeDir, true, word?.built)
        ) {
          return { reachesProduct: true, reason: `systemd-run property "${propName}" covers or reaches GoodVibes state directory.` };
        }
      }
    }
    return null;
  }
  if (propKey !== 'environment') return null;
  if (word?.built) {
    const rawEq = word.raw.indexOf('=');
    const rawEnvPart = rawEq >= 0 ? word.raw.slice(rawEq + 1) : propVal;
    for (const rawTok of rawEnvPart.split(/\s+/).filter(Boolean)) {
      const stripped = rawTok.replace(/^["']|["']$/g, '');
      if (isDynamicAssignmentLhs(undefined, stripped)) {
        return { reachesProduct: true, reason: 'Command passes dynamic Environment property to systemd-run.' };
      }
    }
  }
  for (const tok of splitSystemdEnvironmentTokens(propVal)) {
    const envHit = checkEnvAssignmentToken(tok);
    if (envHit) return envHit;
  }
  return null;
}

function deriveWrapperLongValueFlags(wrapper: string, exclude: readonly string[] = []): ReadonlySet<string> {
  const excluded = new Set(exclude);
  const out = new Set<string>();
  for (const flag of getWrapperValueFlags(wrapper)) {
    if (flag.startsWith('--') && !excluded.has(flag)) out.add(flag);
  }
  return out;
}

function deriveWrapperShortValueChars(wrapper: string, exclude: readonly string[] = []): ReadonlySet<string> {
  const excluded = new Set(exclude);
  const out = new Set<string>();
  for (const flag of getWrapperValueFlags(wrapper)) {
    if (flag.startsWith('-') && !flag.startsWith('--') && flag.length === 2) {
      const ch = flag[1]!;
      if (!excluded.has(ch)) out.add(ch);
    }
  }
  return out;
}

const ENV_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('env');
const ENV_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('env');
const ENV_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('env');
const SUDO_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('sudo');
const SUDO_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('sudo');
const SUDO_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('sudo');
const SUDO_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('sudo');
const SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('systemd-run', ['--setenv', '--property', '--working-directory']);
const SYSTEMD_RUN_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('systemd-run');
const SYSTEMD_RUN_OTHER_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('systemd-run', ['E', 'p']);
const STRACE_OTHER_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('strace', ['--env']);
const STRACE_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('strace');
const STRACE_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('strace');
const STRACE_OTHER_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('strace', ['E']);

function checkRawInputEnvObject(
  envVal: unknown,
  label: string,
  cmdBaseDirs: readonly string[],
  gvHomes: readonly string[],
  homeDir: string,
): ProductReachResult | null {
  if (envVal === undefined) return null;
  if (!isPlainRecord(envVal)) {
    return { reachesProduct: true, reason: `Malformed non-object "${label}" in tool payload.` };
  }
  for (const [key, value] of Object.entries(envVal)) {
    const keyUpper = key.toUpperCase();
    if (
      keyUpper === 'PATH'
      || keyUpper === 'HOME'
      || keyUpper === 'XDG_CONFIG_HOME'
      || PRODUCT_ENV_MARK_RE.test(keyUpper)
      || RUNS_MORE_CODE_ENV_RE.test(key)
    ) {
      return { reachesProduct: true, reason: `Environment override "${label}.${key}" can redirect or inject code.` };
    }
    if (typeof value !== 'string') {
      return { reachesProduct: true, reason: `Non-string environment value for "${label}.${key}" in tool payload.` };
    }
    if (
      PRODUCT_HOME_LITERAL_RE.test(value)
      || PRODUCT_ENV_MARK_RE.test(value)
      || GOODVIBES_HOME_VAR_RE.test(value)
      || HOME_VAR_RE.test(value)
      || gvHomes.some((home) => value.includes(home))
    ) {
      return { reachesProduct: true, reason: `Environment value "${label}.${key}" references home or GoodVibes state.` };
    }
    const trimmed = value.trim();
    if (trimmed) {
      for (const baseDir of cmdBaseDirs) {
        if (shellPathCandidateReachesHomes(trimmed, baseDir, gvHomes, homeDir, false)) {
          return { reachesProduct: true, reason: `Environment value "${label}.${key}" resolves inside GoodVibes state.` };
        }
        for (const tok of trimmed.split(/\s+/)) {
          if (!tok) continue;
          for (const cand of extractArgPathCandidates(tok)) {
            if (cand && shellPathCandidateReachesHomes(cand, baseDir, gvHomes, homeDir, false)) {
              return { reachesProduct: true, reason: `Environment value "${label}.${key}" references GoodVibes state.` };
            }
          }
        }
      }
    }
  }
  return null;
}

function checkRawInputEnv(
  rawInput: Readonly<Record<string, unknown>> | undefined,
  cmdBaseDirs: readonly string[],
  gvHomes: readonly string[],
  homeDir: string,
): ProductReachResult | null {
  if (!rawInput) return null;
  const inspectContainer = (obj: Readonly<Record<string, unknown>>, labelPrefix: string): ProductReachResult | null => {
    if ('env' in obj && obj['env'] !== undefined) {
      const hit = checkRawInputEnvObject(obj['env'], `${labelPrefix}env`, cmdBaseDirs, gvHomes, homeDir);
      if (hit) return hit;
    }
    if (Array.isArray(obj['commands'])) {
      for (let i = 0; i < obj['commands'].length; i += 1) {
        const item = obj['commands'][i];
        if (isPlainRecord(item) && 'env' in item && item['env'] !== undefined) {
          const hit = checkRawInputEnvObject(item['env'], `${labelPrefix}commands[${i}].env`, cmdBaseDirs, gvHomes, homeDir);
          if (hit) return hit;
        }
      }
    }
    return null;
  };
  const topHit = inspectContainer(rawInput, 'rawInput.');
  if (topHit) return topHit;
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedHit = inspectContainer(nested as Readonly<Record<string, unknown>>, `rawInput.${nestedKey}.`);
      if (nestedHit) return nestedHit;
    }
  }
  return null;
}

function checkLiteralResourceText(text: string): ProductReachResult | null {
  if (PRODUCT_HOME_LITERAL_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command references GoodVibes state home (~/.goodvibes).' };
  }
  if (PRODUCT_ENV_MARK_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command references or modifies GoodVibes environment variable (GOODVIBES_*).' };
  }
  if (PROC_SECRETS_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command inspects /proc process memory, root, or environment.' };
  }
  return null;
}

function checkWholeCommandText(text: string): ProductReachResult | null {
  const literalHit = checkLiteralResourceText(text);
  if (literalHit) return literalHit;
  if (RUNS_MORE_CODE_ASSIGN_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command sets a code-injection or execution-hook environment variable.' };
  }
  if (GIT_EXEC_CONFIG_RE.test(text) || GIT_EXEC_ENV_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command sets git execution/hook config or environment override.' };
  }
  if (SSH_EXEC_OPT_RE.test(text) || SSH_CONFIG_FILE_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command uses ssh exec/config option or targets loopback host.' };
  }
  if (DOCKER_HOME_MOUNT_RE.test(text)) {
    return { reachesProduct: true, reason: 'Container command mounts host home or GoodVibes directory.' };
  }
  return null;
}

/** Parses CSV fields of a container `--mount` value honoring RFC 4180 / Go `encoding/csv` quoted fields (`""` unescaped to `"`), returning `null` on unclosed quotes. */
function parseContainerMountFields(mount: string): readonly string[] | null {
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
  return fields;
}

function checkContainerBindMounts(
  containerTokens: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  tokenBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  const stripOuterRawQuotes = (raw: string): string => {
    if (tokenBuiltFlags !== undefined) return raw;
    if (raw.length >= 2 && ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')))) {
      return raw.slice(1, -1);
    }
    return raw;
  };
  const checkContainerHostSource = (rawSrc: string, isBuilt?: boolean): boolean => {
    const src = rawSrc.trim().replace(/^["']|["']$/g, '');
    if (!src) return false;
    // Fail closed on any dynamic shell variable or command substitution in a container host mount source
    // (`X=/; docker run -v "$X:/host"` or `docker run --mount type=bind,src=$X,dst=/host`), since it can
    // expand to `/` or `$HOME` regardless of the current working directory.
    if (isBuilt !== false && /[$`]/.test(src)) {
      return true;
    }
    // Named Docker volumes have no path separators, no leading `.`/`~`, and no glob/brace/var expansion
    if (!src.startsWith('/') && !src.startsWith('.') && !src.startsWith('~') && !src.includes('/') && !/[$`*?[{]/.test(src)) {
      return false;
    }
    return shellPathCandidateReachesHomes(src, cmdBase, gvHomes, homeDir, true, isBuilt);
  };
  for (let ci = 0; ci < containerTokens.length; ci += 1) {
    const rawTok = containerTokens[ci]!;
    const ct = stripOuterRawQuotes(rawTok);
    let volumeSpec: string | undefined;
    let mountSpec: string | undefined;
    let specBuilt: boolean | undefined;
    if (ct === '--volume' && ci + 1 < containerTokens.length) {
      ci += 1;
      volumeSpec = containerTokens[ci]!.replace(/^["']|["']$/g, '');
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--volume=')) {
      volumeSpec = ct.slice('--volume='.length).replace(/^["']|["']$/g, '');
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct === '--mount' && ci + 1 < containerTokens.length) {
      ci += 1;
      mountSpec = stripOuterRawQuotes(containerTokens[ci]!);
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--mount=')) {
      mountSpec = stripOuterRawQuotes(ct.slice('--mount='.length));
      specBuilt = tokenBuiltFlags?.[ci];
    } else {
      const nextClean = containerTokens[ci + 1]?.replace(/^["']|["']$/g, '');
      const shortV = matchShortValueFlag(ct, nextClean, 'v', CONTAINER_OTHER_SHORT_VALUE_FLAGS);
      if (shortV) {
        const rawVol = shortV.value?.replace(/^["']|["']$/g, '');
        volumeSpec = rawVol?.startsWith('=') ? rawVol.slice(1).replace(/^["']|["']$/g, '') : rawVol;
        specBuilt = tokenBuiltFlags?.[ci + shortV.step - 1];
        ci += shortV.step - 1;
      } else if (
        ct.startsWith('-')
        && !ct.startsWith('--')
        && ct.length >= 2
        && CONTAINER_OTHER_SHORT_VALUE_FLAGS.has(ct[ct.length - 1]!)
        && ![...ct.slice(1, -1)].some((ch) => CONTAINER_OTHER_SHORT_VALUE_FLAGS.has(ch))
      ) {
        // Consume the following token when a short flag ends in a non-volume value flag (e.g. `-e FOO=v/:/host`)
        if (ci + 1 < containerTokens.length) ci += 1;
      }
    }
    if (volumeSpec) {
      const colon = volumeSpec.indexOf(':');
      const hostPart = colon >= 0 ? volumeSpec.slice(0, colon) : volumeSpec;
      if (checkContainerHostSource(hostPart, specBuilt)) {
        return { reachesProduct: true, reason: `Container volume mount "${volumeSpec}" exposes GoodVibes state directory.` };
      }
    }
    if (mountSpec) {
      const fields = parseContainerMountFields(mountSpec);
      if (fields === null) {
        return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" has unclosed CSV quotes.` };
      }
      for (const part of fields) {
        if (specBuilt !== false && /[$`]/.test(part)) {
          return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" uses dynamic mount specification.` };
        }
        const eq = part.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        const k = part.slice(0, eq).trim().toLowerCase();
        if (k === 'src' || k === 'source') {
          const v = part.slice(eq + 1);
          if (checkContainerHostSource(v, specBuilt)) {
            return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" exposes GoodVibes state directory.` };
          }
        }
      }
    }
  }
  return null;
}

function extractArgPathCandidates(rawTok: string): string[] {
  const tok = rawTok.replace(/^["']|["']$/g, '');
  if (!tok) return [];
  const candidatesToCheck: string[] = [];
  const eqIdx = tok.indexOf('=');
  if (eqIdx > 0 && eqIdx < tok.length - 1) {
    const rhs = tok.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
    candidatesToCheck.push(rhs);
    // Also inspect comma-separated `key=val` fragments (e.g. `--mount=type=bind,source=/home/u,target=/mnt`)
    if (rhs.includes(',')) {
      for (const part of rhs.split(',')) {
        const pEq = part.indexOf('=');
        if (pEq > 0 && pEq < part.length - 1) {
          candidatesToCheck.push(part.slice(pEq + 1).replace(/^["']|["']$/g, ''));
        }
      }
    }
  } else if (!tok.startsWith('-')) {
    candidatesToCheck.push(tok);
  } else if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
    // Inspect attached short-flag path arguments (`tar -Csub/link`, `grep -fsub/link`, `curl -Ksub/link`, `tar -xfsub/link`, `ssh -Fsub/link`)
    const shortPathFlagMatch = /^-[a-zA-Z]*?([CfKFoiTdI])(.+)$/.exec(tok);
    if (shortPathFlagMatch?.[2]) {
      const attached = shortPathFlagMatch[2].replace(/^["']|["']$/g, '');
      if (attached) candidatesToCheck.push(attached);
    }
    const directAttached = tok.slice(2).replace(/^["']|["']$/g, '');
    if (directAttached && !candidatesToCheck.includes(directAttached) && /^-[CfKFoiTdIabcrE]/.test(tok)) {
      candidatesToCheck.push(directAttached);
    }
  }
  return candidatesToCheck;
}

function checkRecursiveImplicitCwd(
  recCmd: string,
  argsAfterCmd: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  if (!pathTouchesOrContainsHome(cmdBase, gvHomes, true)) return null;
  const isNarrowingPathToken = (token: string): boolean => {
    if (!token || token.startsWith('-')) return false;
    if (token === '.' || token === '..' || token.includes('/') || token.startsWith('~') || token.startsWith('$HOME') || token.startsWith('${HOME}')) {
      return true;
    }
    const norm = normalizeCandidatePath(token, cmdBase, homeDir);
    return Boolean(norm && existsSync(norm));
  };
  let hasExplicitPathArg = false;

  if (recCmd === 'find') {
    // For `find`, paths MUST appear before the first expression (`-flag`, `(`, `!`)
    for (const rawArg of argsAfterCmd) {
      const a = rawArg.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (a.startsWith('-') || a === '(' || a === '!' || a === ',') break;
      if (isNarrowingPathToken(a)) {
        hasExplicitPathArg = true;
        break;
      }
    }
  } else if (PATTERN_FIRST_SEARCH_CMDS.has(recCmd)) {
    // For rg/grep/ag/fd: first positional arg is the search pattern unless `-e`/`--regexp`/`-f`/`--file` was given
    // (Note: for `fd`, `-e` is `--extension`, NOT a pattern flag!)
    // Fail closed on unknown flags: any flag not in `isKnownBooleanSearchFlag` consumes the next token as its value.
    let hasExplicitPatternFlag = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let j = 0; j < argsAfterCmd.length; j += 1) {
      const a = argsAfterCmd[j]!.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-')) {
        const isPatternFlag = recCmd === 'fd' || recCmd === 'fdfind'
          ? false
          : (a === '-e' || a === '--regexp' || a === '-f' || a === '--file' || a.startsWith('--regexp=') || a.startsWith('--file='));
        if (isPatternFlag) {
          hasExplicitPatternFlag = true;
        }
        if (!isKnownBooleanSearchFlag(recCmd, a)) {
          j += 1; // skip value token of known OR unknown value-taking flag (fail closed)
        }
        continue;
      }
      positionals.push(a);
    }
    const pathArgs = hasExplicitPatternFlag ? positionals : positionals.slice(1);
    hasExplicitPathArg = pathArgs.some((p) => isNarrowingPathToken(p));
  } else {
    // tree/du/tar/rsync/cp/ls -R: fail closed on any non-boolean flag (skipping its value token) and require a genuine narrowing path
    let afterDoubleDash = false;
    for (let j = 0; j < argsAfterCmd.length; j += 1) {
      const a = argsAfterCmd[j]!.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-')) {
        if (!isKnownBooleanSearchFlag(recCmd, a)) j += 1;
        continue;
      }
      if (isNarrowingPathToken(a)) {
        hasExplicitPathArg = true;
        break;
      }
    }
  }

  if (!hasExplicitPathArg) {
    return { reachesProduct: true, reason: `Recursive command "${recCmd}" in "${cmdBase}" covers GoodVibes state directory.` };
  }
  return null;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function resolveLocalHostNames(): readonly string[] {
  const names = new Set<string>();
  try {
    const h = hostname().trim();
    if (h) names.add(h);
  } catch {
    // ignore
  }
  return [...names];
}

function hostIsThisMachine(host: string, localHostNames: readonly string[]): boolean {
  const unquoted = stripMatchingQuotes(host);
  if (/[$`]/.test(unquoted)) return true;
  const withoutScheme = unquoted.replace(/^(?:ssh|scp|sftp|rsync):\/\//i, '').replace(/\/.*$/, '');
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
  } catch {
    // keep rawBare
  }
  const bare = canonical.replace(/\.+$/, '');
  if (bare === '') return false;
  if (
    bare === 'localhost'
    || bare.startsWith('localhost.')
    || bare.endsWith('.localhost')
    || bare === '::1'
    || bare === '::'
    || bare === '0.0.0.0'
    || bare === '0'
    || /^127\./.test(bare)
    || /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d+\.\d+\.\d+|0:0)$/.test(bare)
  ) {
    return true;
  }
  return localHostNames.some((name) => {
    const lower = name.toLowerCase().replace(/\.+$/, '');
    return lower === bare || lower.split('.')[0] === bare;
  });
}

function extractScpRemoteHost(operand: string): string | null {
  const clean = stripMatchingQuotes(operand);
  if (!clean) return null;
  if (/^(?:scp|sftp|ssh):\/\//i.test(clean)) {
    return clean.replace(/^(?:scp|sftp|ssh):\/\//i, '').replace(/\/.*$/, '');
  }
  // Skip Windows drive letters (e.g. C:\foo or C:/foo)
  if (/^[A-Za-z]:[\\/]/.test(clean)) return null;
  // Bracketed IPv6 remote spec: `[::1]:path` or `user@[::1]:path`
  const ipv6Match = /^(?:[^/@:\s]+@)?(\[[^\]]+\]):/.exec(clean);
  if (ipv6Match) return ipv6Match[1]!;
  const colonIdx = clean.indexOf(':');
  if (colonIdx <= 0) return null;
  const slashIdx = clean.indexOf('/');
  if (slashIdx >= 0 && slashIdx < colonIdx) return null;
  return clean.slice(0, colonIdx);
}

function checkRemoteShellArgs(
  name: string,
  args: readonly string[],
  localHostNames: readonly string[],
): ProductReachResult | null {
  let firstPosIdx = args.length;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === '--') {
      firstPosIdx = at + 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      firstPosIdx = at;
      break;
    }
    if (word.startsWith('--')) {
      if (name === 'mosh') {
        if (
          word === '--ssh' || word.startsWith('--ssh=')
          || word === '--client' || word.startsWith('--client=')
          || word === '--server' || word.startsWith('--server=')
        ) {
          return { reachesProduct: true, reason: `Remote shell "${name}" uses executable override option (${word}).` };
        }
        if (MOSH_VALUE_LONG_OPTIONS.has(word)) {
          at += 1;
        }
      }
      continue;
    }
    for (let i = 1; i < word.length; i += 1) {
      const flag = word[i]!;
      if (flag === 'F' || flag === 'J') {
        return { reachesProduct: true, reason: `Remote shell "${name}" uses -${flag} config/jump option.` };
      }
      if ((name === 'scp' || name === 'sftp') && (flag === 'S' || flag === 'D')) {
        return { reachesProduct: true, reason: `Remote file transfer "${name}" uses -${flag} executable override option.` };
      }
      if (flag === 'o') {
        const optVal = i < word.length - 1 ? word.slice(i + 1) : (args[++at] ?? '');
        if (SSH_EXEC_OPT_VAL_RE.test(optVal)) {
          return { reachesProduct: true, reason: `Remote shell "${name}" uses exec option "${optVal}".` };
        }
        const kv = /^\s*([A-Za-z0-9]+)\s*(?:=|\s+)\s*(.+)$/.exec(optVal);
        if (kv !== null) {
          const optKey = kv[1]!.toLowerCase();
          const optArg = stripMatchingQuotes(kv[2]!);
          if (optKey === 'hostname' && hostIsThisMachine(optArg, localHostNames)) {
            return { reachesProduct: true, reason: `Remote shell "${name}" targets local host via HostName.` };
          }
          if (optKey === 'proxyjump' && optArg.split(',').some((hop) => hostIsThisMachine(hop.trim(), localHostNames))) {
            return { reachesProduct: true, reason: `Remote shell "${name}" jumps through local host.` };
          }
        }
        break;
      }
      const isValFlag =
        name === 'scp'
          ? SCP_VALUE_FLAGS.has(flag)
          : name === 'sftp'
            ? SFTP_VALUE_FLAGS.has(flag)
            : (SSH_VALUE_FLAGS.has(flag) || (name === 'autossh' && flag === 'M'));
      if (isValFlag) {
        if (i === word.length - 1) at += 1;
        break;
      }
    }
  }
  if (name === 'scp') {
    for (let j = firstPosIdx; j < args.length; j += 1) {
      const operand = args[j]!;
      const remoteHost = extractScpRemoteHost(operand);
      if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
        return { reachesProduct: true, reason: `Remote file transfer "scp" connects to this machine ("${operand}").` };
      }
    }
    return null;
  }
  const host = args[firstPosIdx];
  if (host !== undefined) {
    const candidateHost = name === 'sftp' ? (extractScpRemoteHost(host) ?? host) : host;
    if (hostIsThisMachine(candidateHost, localHostNames)) {
      return { reachesProduct: true, reason: `Remote shell "${name}" connects to this machine ("${host}").` };
    }
  }
  return null;
}

function extractRsyncRemoteHost(operand: string): string | null {
  const clean = stripMatchingQuotes(operand);
  if (!clean) return null;
  if (/^rsync:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (parsed.hostname) return parsed.hostname;
    } catch {
      // Fallback to authority extraction below
    }
    return clean.replace(/^rsync:\/\//i, '').replace(/\/.*$/, '') || null;
  }
  return extractScpRemoteHost(clean);
}

function checkRsyncArgs(args: readonly string[], localHostNames: readonly string[]): ProductReachResult | null {
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (!afterDoubleDash && word === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && word.startsWith('-') && word !== '-') {
      if (
        word === '-e'
        || word === '--rsh'
        || word.startsWith('--rsh=')
        || word === '--rsync-path'
        || word.startsWith('--rsync-path=')
      ) {
        return { reachesProduct: true, reason: `Command "rsync" uses arbitrary remote shell/program option (${word}).` };
      }
      if (!word.startsWith('--') && word.length > 2) {
        const eMatch = matchShortValueFlag(word, args[i + 1], 'e', RSYNC_OTHER_SHORT_VALUE_FLAGS);
        if (eMatch) {
          return { reachesProduct: true, reason: `Command "rsync" uses -e remote shell option (${word}).` };
        }
      }
      if (!word.startsWith('--') && word.length >= 2) {
        for (let pos = 1; pos < word.length; pos += 1) {
          const ch = word[pos]!;
          if (RSYNC_OTHER_SHORT_VALUE_FLAGS.has(ch)) {
            if (pos === word.length - 1 && i + 1 < args.length) {
              i += 1;
            }
            break;
          }
          if (!/[A-Za-z]/.test(ch)) break;
        }
      }
      continue;
    }
    const remoteHost = extractRsyncRemoteHost(word);
    if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
      return { reachesProduct: true, reason: `Command "rsync" connects to this machine ("${word}").` };
    }
  }
  return null;
}

const TAR_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--create', '--extract', '--get', '--list', '--append', '--update', '--catenate', '--concatenate',
  '--compare', '--diff', '--delete',
  '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
  '--auto-compress', '--no-auto-compress', '--compress', '--uncompress',
  '--verbose', '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
  '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files', '--overwrite',
  '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference', '--hard-dereference',
  '--one-file-system', '--sparse', '--utc', '--full-time', '--show-omitted-dirs',
  '--ignore-zeros', '--read-full-records', '--check-links', '--no-recursion', '--recursion',
  '--null', '--no-null', '--unquote', '--no-unquote', '--ignore-case', '--no-ignore-case',
  '--wildcards', '--no-wildcards', '--anchored', '--no-anchored', '--wildcards-match-slash',
  '--exclude-vcs', '--exclude-vcs-ignores', '--exclude-backups', '--exclude-caches',
  '--exclude-caches-under', '--exclude-caches-all', '--xattrs', '--no-xattrs', '--acls', '--no-acls',
  '--selinux', '--no-selinux', '--no-mac-metadata', '--disable-copyfile',
  '--delay-directory-restore', '--no-delay-directory-restore', '--keep-directory-symlink',
  '--keep-newer-files', '--touch', '--to-stdout', '--test-label', '--verify', '--multi-volume',
  '--seek', '--no-seek', '--check-device', '--no-check-device', '--clamp-mtime',
  '--verbatim-files-from', '--no-verbatim-files-from', '--restrict',
  '--help', '--version', '--usage', '--show-defaults',
]);

const TAR_SAFE_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--directory', '--exclude', '--exclude-from', '--files-from', '--strip-components', '--strip',
  '--transform', '--xform', '--format', '--blocking-factor', '--record-size', '--tape-length',
  '--label', '--newer', '--after-date', '--newer-mtime', '--mtime', '--owner', '--group', '--mode',
  '--sort', '--quoting-style', '--add-file', '--starting-file', '--listed-incremental', '--level',
  '--suffix', '--warning', '--exclude-tag', '--exclude-tag-under', '--exclude-tag-all',
  '--owner-map', '--group-map', '--index-file',
]);

const TAR_SAFE_OPTIONAL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--checkpoint', '--backup', '--totals', '--sparse-version',
]);

function checkTarArgs(args: readonly string[], localHostNames: readonly string[]): ProductReachResult | null {
  let forceLocal = false;
  const archiveOperands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === '--') break;
    if (i === 0 && !word.startsWith('-') && /^[A-Za-z0-9]+$/.test(word)) {
      if (/[IF]/.test(word)) {
        return {
          reachesProduct: true,
          reason: `Command "tar" executes arbitrary program via old-style option bundle (${word}).`,
        };
      }
      let cursor = 1;
      for (let j = 0; j < word.length; j += 1) {
        const ch = word[j]!;
        if (ch === 'f') {
          const archive = args[cursor];
          if (archive !== undefined) {
            archiveOperands.push(archive);
            cursor += 1;
          }
        } else if (TAR_OTHER_SHORT_VALUE_FLAGS.has(ch)) {
          if (cursor < args.length) cursor += 1;
        }
      }
      i = cursor - 1;
      continue;
    }
    if (!word.startsWith('-') || word === '-') continue;
    if (word === '--force-local') {
      forceLocal = true;
      continue;
    }
    if (word === '--file') {
      const archive = args[i + 1];
      if (archive !== undefined) {
        archiveOperands.push(archive);
        i += 1;
      }
      continue;
    }
    if (word.startsWith('--file=')) {
      archiveOperands.push(word.slice('--file='.length));
      continue;
    }
    if (word === '--to-command' || word.startsWith('--to-command=')) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via ${word}.` };
    }
    if (word === '--use-compress-program' || word.startsWith('--use-compress-program=')) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary compress program via ${word}.` };
    }
    if (
      word === '--rsh-command' || word.startsWith('--rsh-command=')
      || word === '--rmt-command' || word.startsWith('--rmt-command=')
      || word === '--info-script' || word.startsWith('--info-script=')
      || word === '--new-volume-script' || word.startsWith('--new-volume-script=')
    ) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary program via ${word}.` };
    }
    if (word.startsWith('--checkpoint-action=')) {
      const val = word.slice('--checkpoint-action='.length);
      if (/^exec=/i.test(val) || /[$`]/.test(val)) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via ${word}.` };
      }
      continue;
    }
    if (word === '--checkpoint-action') {
      const next = args[i + 1];
      if (next === undefined || /^exec=/i.test(next) || /[$`]/.test(next)) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via --checkpoint-action.` };
      }
      i += 1;
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (TAR_SAFE_VALUE_LONG_FLAGS.has(flagName) || TAR_SAFE_OPTIONAL_LONG_FLAGS.has(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `Command "tar" uses unrecognized or abbreviated long option "${word}".` };
      }
      if (TAR_SAFE_VALUE_LONG_FLAGS.has(word)) {
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (TAR_SAFE_BOOL_LONG_FLAGS.has(word) || TAR_SAFE_OPTIONAL_LONG_FLAGS.has(word)) {
        continue;
      }
      return { reachesProduct: true, reason: `Command "tar" uses unrecognized or abbreviated long option "${word}".` };
    }
    if (word === '-I' || word === '-F') {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary program via ${word}.` };
    }
    if (!word.startsWith('--') && word.length >= 2) {
      const iMatch = matchShortValueFlag(word, args[i + 1], 'I', TAR_OTHER_SHORT_VALUE_FLAGS);
      if (iMatch) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary compress program via ${word}.` };
      }
      const fScriptMatch = matchShortValueFlag(word, args[i + 1], 'F', TAR_OTHER_SHORT_VALUE_FLAGS);
      if (fScriptMatch) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary script via ${word}.` };
      }
      // Consume value for `-f <archive>` so archive filename is not misread as a flag and can be checked for remote hosts
      const fMatch = matchShortValueFlag(word, args[i + 1], 'f', TAR_OTHER_SHORT_VALUE_FLAGS_FOR_F);
      if (fMatch) {
        if (fMatch.value !== undefined) archiveOperands.push(fMatch.value);
        if (fMatch.step === 2) i += 1;
      }
    }
  }
  if (!forceLocal) {
    for (const archive of archiveOperands) {
      const remoteHost = extractScpRemoteHost(archive);
      if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
        return {
          reachesProduct: true,
          reason: `Command "tar" connects to remote archive on this machine ("${archive}").`,
        };
      }
    }
  }
  return null;
}

function matchShortValueFlag(
  token: string,
  nextToken: string | undefined,
  targetChar: string,
  otherValueFlags: ReadonlySet<string>,
): { readonly value: string | undefined; readonly step: number } | undefined {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return undefined;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) {
      if (pos === token.length - 1) {
        return { value: nextToken, step: nextToken !== undefined ? 2 : 1 };
      }
      return { value: token.slice(pos + 1), step: 1 };
    }
    if (!/[A-Za-z]/.test(ch) || otherValueFlags.has(ch) || otherValueFlags.has(`-${ch}`)) {
      return undefined;
    }
  }
  return undefined;
}

function hasShortBoolFlag(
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

function checkGitExecArgs(args: readonly string[]): ProductReachResult | null {
  const gitConfigPairRuns = (pair: string | undefined): boolean => {
    if (pair === undefined) return true;
    const key = (pair.split('=')[0] ?? '').trim().toLowerCase();
    if (key === '' || /[$`]/.test(key)) return true;
    return GIT_RUNNING_KEY_RE.test(key);
  };
  let at = 0;
  for (; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === '--') return null;
    const pair =
      word === '-c' || word === '--config-env'
        ? args[++at]
        : word.startsWith('--config-env=')
          ? word.slice('--config-env='.length)
          : /^-c./.test(word)
            ? word.slice(2)
            : undefined;
    if (pair !== undefined || word === '-c' || word === '--config-env') {
      if (gitConfigPairRuns(pair)) {
        return { reachesProduct: true, reason: `Command sets git execution/hook config "${pair ?? word}".` };
      }
      continue;
    }
    if (word === '--exec-path' || word.startsWith('--exec-path=')) {
      if (word !== '--exec-path' || args[at + 1] !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git --exec-path.' };
      }
      continue;
    }
    if (
      word === '-C'
      || word === '--git-dir'
      || word === '--work-tree'
      || word === '--namespace'
      || word === '--super-prefix'
      || word === '--list-cmds'
      || word === '--attr-source'
    ) {
      at += 1;
      continue;
    }
    if (word.startsWith('-')) continue;
    break;
  }

  const sub = args[at];
  if (sub === undefined) return null;
  const subArgs = args.slice(at + 1);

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
        return { reachesProduct: true, reason: 'Command opens interactive git config editor.' };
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
    if (plain[0] === 'edit') {
      return { reachesProduct: true, reason: 'Command opens interactive git config editor.' };
    }
    if (renameSection || plain[0] === 'rename-section') {
      const renameArgs = plain[0] === 'rename-section' ? plain.slice(1) : plain;
      const targetSection = renameArgs[1];
      if (targetSection === undefined || /[$`]/.test(targetSection)) {
        return { reachesProduct: true, reason: 'Command renames a git config section dynamically.' };
      }
      const prefix = (targetSection.split('.')[0] ?? '').trim().toLowerCase();
      if (prefix === '' || GIT_RUNNING_SECTIONS.has(prefix)) {
        return { reachesProduct: true, reason: `Command renames git execution/hook config section "${targetSection}".` };
      }
      return null;
    }
    const words = ['set', 'get', 'unset', 'list', 'remove-section'].includes(plain[0] ?? '') ? plain.slice(1) : plain;
    const sets = plain[0] === 'set' || (!reads && plain[0] !== 'get' && plain[0] !== 'list' && plain[0] !== 'unset' && plain[0] !== 'remove-section' && words.length >= 2);
    if (!sets) return null;
    const key = (words[0] ?? '').trim().toLowerCase();
    if (key === '' || /[$`]/.test(key) || GIT_RUNNING_KEY_RE.test(key)) {
      return { reachesProduct: true, reason: `Command configures git execution/hook key "${words[0] ?? ''}".` };
    }
    return null;
  }

  if (sub === 'filter-branch') {
    return { reachesProduct: true, reason: 'Command runs git filter-branch with arbitrary shell filters.' };
  }

  if (sub === 'submodule') {
    for (let index = 0; index < subArgs.length; index += 1) {
      const word = subArgs[index]!;
      if (word === '--') {
        if (subArgs[index + 1] === 'foreach') {
          return { reachesProduct: true, reason: 'Command runs arbitrary shell via git submodule foreach.' };
        }
        return null;
      }
      if (word.startsWith('-')) continue;
      if (word === 'foreach') {
        return { reachesProduct: true, reason: 'Command runs arbitrary shell via git submodule foreach.' };
      }
      return null;
    }
    return null;
  }

  if (sub === 'bisect') {
    const action = subArgs.find((word) => !word.startsWith('-'));
    if (action === 'run') {
      return { reachesProduct: true, reason: 'Command runs arbitrary script via git bisect run.' };
    }
    return null;
  }

  const cloneOtherForU = new Set(['o', 'b', 'c', 'j']);
  const cloneOtherForC = new Set(['o', 'b', 'u', 'j']);
  const lsRemoteOtherForU: ReadonlySet<string> = new Set();
  const rebaseOtherForX = new Set(['C', 's', 'X', 'S']);
  const difftoolOtherForX = new Set(['t']);
  const grepOtherForO = new Set(['e', 'f', 'A', 'B', 'C', 'm']);
  const instawebOtherForB = new Set(['p', 'd', 'm']);
  const instawebOtherForD = new Set(['p', 'b', 'm']);

  for (let index = 0; index < subArgs.length; index += 1) {
    const word = subArgs[index]!;
    if (word === '--') break;
    if (
      word === '--upload-pack' || word.startsWith('--upload-pack=')
      || word === '--receive-pack' || word.startsWith('--receive-pack=')
    ) {
      return { reachesProduct: true, reason: `Command overrides git executable via ${word}.` };
    }
    if (sub === 'grep') {
      if (word === '--open-files-in-pager' || word.startsWith('--open-files-in-pager=')) {
        return { reachesProduct: true, reason: `Command executes arbitrary pager via git grep ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'O', grepOtherForO) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary pager via git grep ${word}.` };
      }
      if (!word.startsWith('--') && word.startsWith('-') && word.length >= 2) {
        for (let pos = 1; pos < word.length; pos += 1) {
          const ch = word[pos]!;
          if (grepOtherForO.has(ch)) {
            if (pos === word.length - 1 && index + 1 < subArgs.length) index += 1;
            break;
          }
          if (!/[A-Za-z]/.test(ch)) break;
        }
      }
    }
    if (sub === 'send-email') {
      if (word === '--sendmail-cmd' || word.startsWith('--sendmail-cmd=')) {
        return { reachesProduct: true, reason: `Command executes arbitrary command via git send-email ${word}.` };
      }
      if (word === '--smtp-server') {
        const next = subArgs[index + 1];
        if (next === undefined || next.startsWith('/') || /[$`]/.test(next)) {
          return { reachesProduct: true, reason: 'Command executes local program via git send-email --smtp-server.' };
        }
        index += 1;
        continue;
      }
      if (word.startsWith('--smtp-server=')) {
        const val = word.slice('--smtp-server='.length);
        if (val === '' || val.startsWith('/') || /[$`]/.test(val)) {
          return { reachesProduct: true, reason: `Command executes local program via git send-email ${word}.` };
        }
        continue;
      }
    }
    if (sub === 'instaweb' || sub === 'web--browse') {
      if (
        word === '--browser' || word.startsWith('--browser=')
        || (sub === 'web--browse' && (word === '--tool' || word.startsWith('--tool=')))
        || (sub === 'instaweb' && (word === '--httpd' || word.startsWith('--httpd=')))
      ) {
        return { reachesProduct: true, reason: `Command executes arbitrary program via git ${sub} ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'b', instawebOtherForB) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary browser via git ${sub} -b.` };
      }
      if (sub === 'instaweb' && matchShortValueFlag(word, subArgs[index + 1], 'd', instawebOtherForD) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary httpd via git ${sub} -d.` };
      }
    }
    if (
      (sub === 'clone' || sub === 'init')
      && (word === '--template' || word.startsWith('--template='))
    ) {
      return { reachesProduct: true, reason: `Command overrides git template directory via ${word}.` };
    }
    if (
      (sub === 'push' || sub === 'send-pack' || sub === 'archive' || sub === 'rebase')
      && (word === '--exec' || word.startsWith('--exec='))
    ) {
      return { reachesProduct: true, reason: `Command executes arbitrary command via git ${sub} ${word}.` };
    }
    if (sub === 'difftool') {
      if (word === '--extcmd' || word.startsWith('--extcmd=')) {
        return { reachesProduct: true, reason: `Command executes arbitrary command via git difftool ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', difftoolOtherForX) !== undefined) {
        return { reachesProduct: true, reason: 'Command executes arbitrary command via git difftool -x.' };
      }
    }
    if (sub === 'rebase') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', rebaseOtherForX) !== undefined) {
        return { reachesProduct: true, reason: 'Command executes arbitrary command via git rebase -x.' };
      }
    }
    if (sub === 'ls-remote') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', lsRemoteOtherForU) !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git upload-pack via git ls-remote -u.' };
      }
    }
    if (sub === 'clone') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', cloneOtherForU) !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git upload-pack via git clone -u.' };
      }
      if (word === '-c' || word === '--config') {
        if (gitConfigPairRuns(subArgs[index + 1])) {
          return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${subArgs[index + 1] ?? ''}".` };
        }
        index += 1;
        continue;
      }
      if (word.startsWith('--config=')) {
        if (gitConfigPairRuns(word.slice('--config='.length))) {
          return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${word}".` };
        }
        continue;
      }
      const shortC = matchShortValueFlag(word, subArgs[index + 1], 'c', cloneOtherForC);
      if (shortC !== undefined) {
        if (gitConfigPairRuns(shortC.value)) {
          return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${shortC.value ?? ''}".` };
        }
        index += shortC.step - 1;
        continue;
      }
    }
  }
  return null;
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
 * preceding token and control-paren tracking), and folds non-comment `\\\r?\n` line continuations
 * to spaces. Reports `unterminated: true` fail-closed on unclosed strings, regexes, or classes.
 */
function stripAwkLiteralsAndComments(code: string): { readonly stripped: string; readonly unterminated: boolean } {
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
      let closed = false;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\') {
          if (i + 1 >= len) {
            return { stripped: out, unterminated: true };
          }
          i += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { stripped: out, unterminated: true };
      }
      out += ' "" ';
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\') {
          if (i + 1 >= len) {
            return { stripped: out, unterminated: true };
          }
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
            return { stripped: out, unterminated: true };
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
        if (c === '/') {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed || inClass) {
        return { stripped: out, unterminated: true };
      }
      out += ' // ';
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
  return { stripped: out, unterminated: false };
}

function awkCodeReaches(code: string): boolean {
  if (PRODUCT_HOME_LITERAL_RE.test(code) || checkWholeCommandText(code) !== null) return true;
  const { stripped, unterminated } = stripAwkLiteralsAndComments(code);
  if (unterminated) return true;
  return (
    /\bsystem\s*\(|\|&?\s*getline|\bgetline(?:\s+[^<>;|}&{\n]+)?\s*</.test(stripped)
    || /\bprint[f]?\b[^;}]*[|>]/.test(stripped)
    || /\b(?:ARGV|SYMTAB|FUNCTAB|ENVIRON)\b|@[A-Za-z_]|\bclose\s*\(/.test(stripped)
  );
}

const AWK_SHORT_BOOL_FLAGS = new Set([
  'b', 'c', 'C', 'g', 'h', 'I', 'k', 'M', 'n', 'N', 'O', 'P', 'r', 's', 'S', 't', 'V',
]);

const AWK_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--bignum', '--characters-as-bytes', '--copyright', '--csv', '--gen-pot', '--help',
  '--lint-old', '--non-decimal-data', '--no-optimize', '--optimize', '--posix',
  '--re-interval', '--sandbox', '--traditional', '--use-lc-numeric', '--version',
]);
const AWK_SAFE_OPTIONAL_LONG_FLAGS: ReadonlySet<string> = new Set(['--lint']);

function checkAwkArgs(
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
): ProductReachResult | null {
  const programFiles: string[] = [];
  const sourceSnippets: string[] = [];
  const awkLongValueFlags = new Set(['--field-separator', '--assign']);
  let positionalAt = args.length;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === '--') {
      positionalAt = at + 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      positionalAt = at;
      break;
    }
    if (word.startsWith('--')) {
      if (word === '--load' || word.startsWith('--load=')) {
        return { reachesProduct: true, reason: 'awk loads dynamic extension (--load/-l).' };
      }
      if (
        word === '--debug' || word.startsWith('--debug=')
        || word === '--profile' || word.startsWith('--profile=')
        || word === '--pretty-print' || word.startsWith('--pretty-print=')
        || word === '--dump-variables' || word.startsWith('--dump-variables=')
      ) {
        return { reachesProduct: true, reason: `awk uses restricted debug or file-writing option (${word}).` };
      }
      if (word === '--file' || word === '--exec' || word === '--include') {
        const val = args[at + 1];
        if (val === undefined) return { reachesProduct: true, reason: `awk ${word} missing program file.` };
        programFiles.push(val);
        at += 1;
        continue;
      }
      if (word.startsWith('--file=') || word.startsWith('--exec=') || word.startsWith('--include=')) {
        programFiles.push(word.slice(word.indexOf('=') + 1));
        continue;
      }
      if (word === '--source') {
        const val = args[at + 1];
        if (val === undefined) return { reachesProduct: true, reason: `awk ${word} missing source text.` };
        sourceSnippets.push(val);
        at += 1;
        continue;
      }
      if (word.startsWith('--source=')) {
        sourceSnippets.push(word.slice('--source='.length));
        continue;
      }
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (awkLongValueFlags.has(flagName) || AWK_SAFE_OPTIONAL_LONG_FLAGS.has(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `awk uses unrecognized or abbreviated long option "${word}".` };
      }
      if (awkLongValueFlags.has(word)) {
        if (at + 1 >= args.length) return { reachesProduct: true, reason: `awk ${word} missing value.` };
        at += 1;
        continue;
      }
      if (AWK_SAFE_BOOL_LONG_FLAGS.has(word) || AWK_SAFE_OPTIONAL_LONG_FLAGS.has(word)) {
        continue;
      }
      return { reachesProduct: true, reason: `awk uses unrecognized or abbreviated long option "${word}".` };
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (ch === 'l') {
        return { reachesProduct: true, reason: 'awk loads dynamic extension (--load/-l).' };
      }
      if (ch === 'f' || ch === 'E' || ch === 'i') {
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          programFiles.push(attached);
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: `awk -${ch} missing program file.` };
          programFiles.push(val);
          at += 1;
        }
        break;
      }
      if (ch === 'e') {
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          sourceSnippets.push(attached);
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: 'awk -e missing source text.' };
          sourceSnippets.push(val);
          at += 1;
        }
        break;
      }
      if (ch === 'F' || ch === 'v') {
        const attached = word.slice(pos + 1);
        if (attached.length === 0) {
          if (at + 1 >= args.length) return { reachesProduct: true, reason: `awk -${ch} missing value.` };
          at += 1;
        }
        break;
      }
      if (!AWK_SHORT_BOOL_FLAGS.has(ch)) {
        return { reachesProduct: true, reason: `awk uses unrecognized or restricted short option "-${ch}" in "${word}".` };
      }
    }
  }
  for (const fileWord of programFiles) {
    const norm = normalizeCandidatePath(fileWord, cmdBase, homeDir);
    if (!norm) return { reachesProduct: true, reason: `awk program file "${fileWord}" could not be resolved.` };
    try {
      const st = statSync(norm);
      if (!st.isFile() || st.size > 256 * 1024) {
        return { reachesProduct: true, reason: `awk program file "${fileWord}" cannot be safely inspected.` };
      }
      const text = readFileSync(norm, 'utf8');
      if (awkCodeReaches(text)) {
        return { reachesProduct: true, reason: `awk program file "${fileWord}" executes commands or accesses environment/files.` };
      }
    } catch {
      return { reachesProduct: true, reason: `awk program file "${fileWord}" could not be read.` };
    }
  }
  for (const snippet of sourceSnippets) {
    if (awkCodeReaches(snippet)) {
      return { reachesProduct: true, reason: 'awk program executes commands or accesses environment/files.' };
    }
  }
  if (programFiles.length === 0 && sourceSnippets.length === 0) {
    const code = args[positionalAt] ?? '';
    if (code && awkCodeReaches(code)) {
      return { reachesProduct: true, reason: 'awk program executes commands or accesses environment/files.' };
    }
  }
  return null;
}

const BUN_DENO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd', '--env-file', '-F', '--filter', '--port',
  '--conditions', '--define', '-d', '--tsconfig-override',
  '--title', '--import-map', '--lock', '--ext', '--cert', '--location', '--seed',
  '--log-level', '--main-fields', '--extension-order', '--jsx-factory',
  '--jsx-fragment', '--jsx-import-source', '--jsx-runtime', '--console-depth',
  '--drop', '--feature', '--install', '--unhandled-rejections',
  '--dns-result-order', '--max-http-header-size', '--cpu-prof-interval',
  '--cpu-prof-name', '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir',
  '--cron-title', '--cron-period', '--v8-flags', '--node-modules-dir',
  '--ca-file', '--tls-cipher-list',
]);
const BUN_DENO_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--silent', '--bun', '-b', '--watch', '--hot', '--smol', '--no-clear-screen',
  '--no-env-file', '--no-install', '--no-macros', '--prefer-offline', '--prefer-latest',
  '--no-check', '--no-prompt', '--no-lock', '--no-remote', '--no-npm', '--no-config',
  '--cached-only', '--quiet', '-q', '-v', '-V', '--version', '-h', '--help', '-A',
  '--allow-all', '--allow-read', '--allow-write', '--allow-net', '--allow-env',
  '--allow-run', '--allow-ffi', '--allow-sys', '--allow-hrtime', '--allow-import',
  '--deny-read', '--deny-write', '--deny-net', '--deny-env', '--deny-run', '--deny-ffi', '--deny-sys',
  '--unstable', '--inspect', '--inspect-wait', '--inspect-brk',
]);
const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '--conditions', '--inspect-port', '--env-file', '--env-file-if-exists',
  '--input-type', '--title', '--redirect-warnings', '--diagnostic-dir',
  '--max-old-space-size', '--v8-pool-size', '--unhandled-rejections', '--dns-result-order',
  '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
  '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
]);
const PYTHON_VALUE_FLAGS: ReadonlySet<string> = new Set(['-W', '-X', '-Q']);
const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-C', '-E', '-F', '-K']);
const RUBY_ATTACHED_OPTIONAL_FLAGS: ReadonlySet<string> = new Set(['-x', '-i']);
const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);
const PERL_ATTACHED_OPTIONAL_FLAGS: ReadonlySet<string> = new Set(['-i', '-x']);
const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-f', '--file']);
const EMPTY_INTERP_FLAGS: ReadonlySet<string> = new Set();

const INTERPRETER_SHARED_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-v', '-V', '--version', '-h', '--help', '-q', '--quiet', '-i', '-s', '-S', '-u', '-B', '-w', '-t', '-T', '-a', '-n', '-b',
  '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-deprecation', '--enable-source-maps',
  '--experimental-strip-types', '--preserve-symlinks', '--preserve-symlinks-main', '--test', '--watch', '--check',
]);
const PYTHON_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-O', '-I', '-E', '-P', '-d', '-x']);
const PERL_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W', '-X', '-C', '-l']);
const RUBY_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W', '-d', '-l', '-S']);
const PHP_BOOL_FLAGS: ReadonlySet<string> = new Set(['-v', '-h', '--help', '--version', '-l', '-n', '-q', '-s', '-w', '-m', '--modules', '--ini', '--no-php-ini']);
const BENIGN_INTERPRETER_QUERY_FLAGS: ReadonlySet<string> = new Set(['-v', '-V', '--version', '-h', '--help']);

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

const CODE_HOME_RE = /expanduser\s*\(|\bhomedir\s*\(|Path\.home\s*\(|Dir\.home\b|getpwuid|expand_path\s*\(\s*['"]~|['"`]~\/|getenv\s*\(\s*['"]HOME['"]|environ(?:\.get)?\s*[[(]\s*['"]HOME['"]|process\.env\.HOME\b|process\.env\[\s*['"]HOME['"]|Bun\.env\.HOME\b|Deno\.env\.get\s*\(\s*['"]HOME|ENV\[\s*['"]HOME['"]|\$ENV\{\s*['"]?HOME|UserHomeDir|\$HOME\b/;
const CODE_PROC_RE = /\/proc\/[^'"`\s]*(?:environ|cmdline|\/mem\b)|['"`]\/proc\/?['"`]/;
const CODE_RUNS_RE = /\b(?:os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|subprocess\b|pty\.spawn|commands\.getoutput|child_process|execSync|spawnSync|execFile\w*|Bun\.spawn\w*|Bun\.\$|Deno\.(?:run|Command)|IO\.popen|Open3\b|Process\.spawn|Kernel\.(?:system|exec|spawn)|shell_exec|passthru|proc_open|Runtime\.getRuntime)\b|\bsystem\s*\(|\bpopen\s*\(|\bexec[lv]?p?e?\s*\(|%x[({[]|\bqx\s*[({[/]/;
const CODE_BUILT_RE = /(['"])[^'"\n]*\1\s*(?:\+|\.\.?|,)\s*(['"])|\.join\s*\(|\bchr\s*\(|fromCharCode|\bb64decode|base64|\batob\s*\(|\.decode\s*\(|fromhex|unhexlify|\[::-1\]|\.reverse\s*\(|\bcodecs\b|rot13|\bpack\s*\(|\$\{|%\s*\(|\bf['"]|\.format\s*\(|\bsprintf\b|\bconcat\s*\(|\beval\s*\(|new Function\s*\(|\bcompile\s*\(/;

function codeReachesProduct(code: string, gvHomes: readonly string[]): boolean {
  if (
    /(['"`])goodvibes(?:-agent|-daemon)?\1/.test(code)
    || /\bgoodvibes(?:-agent|-daemon)?\s+(?:do|find|run|serve|pair|secrets|config|permissions|capabilities)\b/.test(code)
    || PRODUCT_HOME_LITERAL_RE.test(code)
    || PRODUCT_ENV_MARK_RE.test(code)
    || GOODVIBES_HOME_VAR_RE.test(code)
    || gvHomes.some((h) => code.includes(h))
  ) {
    return true;
  }
  if (CODE_HOME_RE.test(code) || CODE_PROC_RE.test(code)) return true;
  if (CODE_RUNS_RE.test(code) && CODE_BUILT_RE.test(code)) return true;
  return false;
}

const BUNX_REACH_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--bun', '-b', '--yes', '-y', '--no-install', '--silent',
  '--prefer-offline', '--prefer-latest', '-h', '--help', '-v', '-V', '--version',
]);
const NPX_REACH_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-y', '--yes', '-q', '--quiet', '--no-install', '--no',
  '--prefer-online', '--prefer-offline', '--offline', '--ignore-existing',
  '-h', '--help', '-v', '-V', '--version',
]);
const NPX_REACH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cache', '--prefix', '--workspace', '-w',
]);

function checkInterpreterChdirTarget(
  label: string,
  dir: string | undefined,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  isDynamic?: boolean,
): ProductReachResult | null {
  if (dir === undefined || dir.trim() === '' || isDynamic || /[$`]/.test(dir)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" changes working directory to dynamic or empty target ("${dir ?? ''}").`,
    };
  }
  if (shellPathCandidateReachesHomes(dir, cmdBase, gvHomes, homeDir, true, isDynamic)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" working directory "${dir}" reaches or encloses GoodVibes state directory.`,
    };
  }
  const resolvedDir = normalizeCandidatePath(dir, cmdBase, homeDir);
  if (resolvedDir === null || pathTouchesOrContainsHome(resolvedDir, gvHomes, true)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" working directory "${dir}" reaches or encloses GoodVibes state directory.`,
    };
  }
  return null;
}

function checkBunXArgs(
  label: 'bunx' | 'bun x',
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  if (args.length > 0 && args.every((w) => BENIGN_INTERPRETER_QUERY_FLAGS.has(w))) {
    return null;
  }
  let at = 0;
  while (at < args.length) {
    const word = args[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') break;
    if (argBuiltFlags?.[at]) {
      return { reachesProduct: true, reason: `Command "${label}" uses dynamic option "${word}".` };
    }
    if (
      word === '-p'
      || word === '--package'
      || word.startsWith('--package=')
      || (!word.startsWith('--') && /^-[A-Za-z]*p/.test(word))
    ) {
      return {
        reachesProduct: true,
        reason: `Command "${label}" specifies external package option (${word}) whose code cannot be verified.`,
      };
    }
    if (word === '--cwd' || word.startsWith('--cwd=')) {
      const targetDir = word === '--cwd' ? args[at + 1] : word.slice('--cwd='.length);
      const isDyn = word === '--cwd' ? argBuiltFlags?.[at + 1] : argBuiltFlags?.[at];
      const chdirHit = checkInterpreterChdirTarget(label, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      at += word === '--cwd' ? 2 : 1;
      continue;
    }
    if (!word.includes('=') && BUN_DENO_VALUE_FLAGS.has(word)) {
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "${label}" option "${word}" is missing its value.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--') && word.includes('=')) {
      const flagName = word.slice(0, word.indexOf('='));
      if (BUN_DENO_VALUE_FLAGS.has(flagName)) {
        at += 1;
        continue;
      }
      return {
        reachesProduct: true,
        reason: `Command "${label}" uses unrecognized or restricted option "${flagName}" before command.`,
      };
    }
    if (BUNX_REACH_BOOL_FLAGS.has(word) || (!word.startsWith('--') && /^-[byhvV]+$/.test(word))) {
      at += 1;
      continue;
    }
    return {
      reachesProduct: true,
      reason: `Command "${label}" uses unrecognized option "${word}" before command.`,
    };
  }
  if (at >= args.length) {
    return { reachesProduct: true, reason: `Command "${label}" has no executable command operand.` };
  }
  return null;
}

function checkNpxArgs(
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  if (args.length > 0 && args.every((w) => BENIGN_INTERPRETER_QUERY_FLAGS.has(w))) {
    return null;
  }
  let at = 0;
  let sawCallFlag = false;
  while (at < args.length) {
    const word = args[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') break;
    if (argBuiltFlags?.[at]) {
      return { reachesProduct: true, reason: `Command "npx" uses dynamic option "${word}".` };
    }
    if (
      word === '-p'
      || word === '--package'
      || word.startsWith('--package=')
      || (!word.startsWith('--') && /^-[A-Za-z]*p/.test(word))
    ) {
      return {
        reachesProduct: true,
        reason: `Command "npx" specifies external package option (${word}) whose code cannot be verified.`,
      };
    }
    if (word === '-c' || word === '--call') {
      sawCallFlag = true;
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "npx" option "${word}" has no command text.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--call=')) {
      sawCallFlag = true;
      at += 1;
      continue;
    }
    if (!word.startsWith('--') && /^-[yqhvV]*c/.test(word)) {
      sawCallFlag = true;
      const cIdx = word.indexOf('c');
      if (cIdx === word.length - 1) {
        if (at + 1 >= args.length) {
          return { reachesProduct: true, reason: `Command "npx" option "${word}" has no command text.` };
        }
        at += 2;
      } else {
        at += 1;
      }
      continue;
    }
    if (word === '--prefix' || word.startsWith('--prefix=')) {
      const targetDir = word === '--prefix' ? args[at + 1] : word.slice('--prefix='.length);
      const isDyn = word === '--prefix' ? argBuiltFlags?.[at + 1] : argBuiltFlags?.[at];
      const chdirHit = checkInterpreterChdirTarget('npx', targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      at += word === '--prefix' ? 2 : 1;
      continue;
    }
    if (!word.includes('=') && NPX_REACH_VALUE_FLAGS.has(word)) {
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "npx" option "${word}" is missing its value.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--') && word.includes('=')) {
      const flagName = word.slice(0, word.indexOf('='));
      if (NPX_REACH_VALUE_FLAGS.has(flagName)) {
        at += 1;
        continue;
      }
      return {
        reachesProduct: true,
        reason: `Command "npx" uses unrecognized or restricted option "${flagName}" before command.`,
      };
    }
    if (NPX_REACH_BOOL_FLAGS.has(word) || (!word.startsWith('--') && /^-[yqhvV]+$/.test(word))) {
      at += 1;
      continue;
    }
    return {
      reachesProduct: true,
      reason: `Command "npx" uses unrecognized option "${word}" before command.`,
    };
  }
  if (!sawCallFlag && at >= args.length) {
    return { reachesProduct: true, reason: 'Command "npx" has no executable command operand.' };
  }
  return null;
}

const VERSIONED_PYTHON_RE = /^python\d+(?:\.\d+)?t?$/;
const VERSIONED_PYPY_RE = /^pypy\d*(?:\.\d+)?$/;
const VERSIONED_LUA_RE = /^lua(?:jit)?\d*(?:\.\d+)?$/;
const VERSIONED_NODE_RE = /^node(?:js)?\d+(?:\.\d+)?$/;
const VERSIONED_RUBY_RE = /^ruby\d+(?:\.\d+)?$/;
const VERSIONED_PERL_RE = /^perl\d+(?:\.\d+)?$/;
const VERSIONED_PHP_RE = /^php\d+(?:\.\d+)?$/;

function isInlineInterpreterName(rawName: string): boolean {
  const name = rawName.toLowerCase();
  return (
    INLINE_INTERPRETERS.has(name)
    || VERSIONED_PYTHON_RE.test(name)
    || VERSIONED_PYPY_RE.test(name)
    || VERSIONED_LUA_RE.test(name)
    || VERSIONED_NODE_RE.test(name)
    || VERSIONED_RUBY_RE.test(name)
    || VERSIONED_PERL_RE.test(name)
    || VERSIONED_PHP_RE.test(name)
  );
}

function isRecognizedShortFlagCluster(
  word: string,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  attachedOptionalFlags?: ReadonlySet<string>,
  options?: { readonly isPerl?: boolean },
):
  | { readonly kind: 'bool' | 'value-attached' | 'value-next' | 'unknown' | 'inline' | 'module' }
  | { readonly kind: 'attached-optional'; readonly flag: string; readonly attached: string } {
  if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return { kind: 'unknown' };
  const isPerl = options?.isPerl === true;
  if (!isPerl) {
    if (attachedOptionalFlags?.has(word)) return { kind: 'attached-optional', flag: word, attached: '' };
    if (valueFlags.has(word)) return { kind: 'value-next' };
    if (boolFlags.has(word)) return { kind: 'bool' };
  }
  for (let pos = 1; pos < word.length; pos += 1) {
    const rawCh = word[pos]!;
    const ch = `-${rawCh}`;
    if (isPerl) {
      if (rawCh === 'e' || rawCh === 'E' || rawCh === 'c' || rawCh === 'r' || rawCh === 'p') {
        return { kind: 'inline' };
      }
      if (rawCh === 'M' || rawCh === 'm') {
        return { kind: 'module' };
      }
      if (rawCh === '0' || rawCh === 'l') {
        if (
          rawCh === '0'
          && pos + 2 < word.length
          && (word[pos + 1] === 'x' || word[pos + 1] === 'X')
          && /[0-9a-fA-F]/.test(word[pos + 2]!)
        ) {
          pos += 2;
          while (pos + 1 < word.length && /[0-9a-fA-F]/.test(word[pos + 1]!)) {
            pos += 1;
          }
        } else {
          while (pos + 1 < word.length && /[0-7]/.test(word[pos + 1]!)) {
            pos += 1;
          }
        }
        continue;
      }
    }
    if (attachedOptionalFlags?.has(ch)) {
      return { kind: 'attached-optional', flag: ch, attached: word.slice(pos + 1) };
    }
    if (valueFlags.has(ch)) {
      return { kind: pos === word.length - 1 ? 'value-next' : 'value-attached' };
    }
    if (!boolFlags.has(ch)) return { kind: 'unknown' };
  }
  return { kind: 'bool' };
}

function checkInlineInterpreterArgs(
  rawName: string,
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  unsandboxed = true,
): ProductReachResult | null {
  const name = rawName.toLowerCase();
  if (!isInlineInterpreterName(name)) return null;
  const isPython = name === 'python' || name === 'pypy' || VERSIONED_PYTHON_RE.test(name) || VERSIONED_PYPY_RE.test(name);
  const isRuby = name === 'ruby' || VERSIONED_RUBY_RE.test(name);
  const isPerl = name === 'perl' || VERSIONED_PERL_RE.test(name);
  const isPhp = name === 'php' || VERSIONED_PHP_RE.test(name);
  const isLua = VERSIONED_LUA_RE.test(name);
  const isBunOrDeno = name === 'bun' || name === 'deno';
  const isNode = name === 'node' || name === 'nodejs' || name === 'tsx' || name === 'ts-node' || VERSIONED_NODE_RE.test(name);
  const isPwsh = name === 'pwsh' || name === 'powershell';
  const isJulia = name === 'julia';
  const isElixir = name === 'elixir';
  const isErl = name === 'erl';
  const isGuile = name === 'guile';
  const isRacket = name === 'racket';
  const isSwift = name === 'swift';

  const isInlineOrPreload = (word: string): boolean =>
    ['-c', '-e', '-r', '-p', '--eval', '--print', '--require', '--import', '--loader', '--experimental-loader', '--preload'].includes(word)
    || (!word.startsWith('--') && /^-[A-Za-z]*[cerp]/.test(word))
    || (isPhp && (
      ['-d', '-z', '--define', '--zend-extension', '--php-ini'].includes(word)
      || /^--(?:define|zend-extension|php-ini)=/.test(word)
      || (!word.startsWith('--') && /^-[A-Za-z]*[BREFdz]/.test(word))
    ))
    || (isBunOrDeno && (
      word === '--config' || word.startsWith('--config=')
      || word === '--shell' || word.startsWith('--shell=')
    ))
    || (isPerl && !word.startsWith('--') && /^-[A-Za-z]*E/.test(word))
    || (isLua && !word.startsWith('--') && /^-[A-Za-z]*l/.test(word))
    || (isPwsh && /^--?(?:c|command|e|ec|enc|encodedcommand|f|file)(?:=|:|$)/i.test(word))
    || (isJulia && (
      word === '-E' || word === '-L' || word === '--load' || word.startsWith('--load=')
      || (!word.startsWith('--') && /^-[A-Za-z]*[EL]/.test(word))
    ))
    || (isElixir && (
      word === '-S' || word === '-pr' || word === '--rpc-eval' || word.startsWith('--rpc-eval=')
    ))
    || (isErl && (
      word === '-eval' || word === '--eval' || word.startsWith('--eval=') || word === '-s' || word === '-run'
    ))
    || (isGuile && (
      word === '-l' || word === '-s' || (!word.startsWith('--') && /^-[A-Za-z]*[ls]/.test(word))
    ))
    || (isRacket && (
      word === '-f' || word === '-t' || word === '-l' || word === '--load' || word.startsWith('--load=')
      || (!word.startsWith('--') && /^-[A-Za-z]*[ftl]/.test(word))
    ))
    || /^--(?:eval|print|require|import|loader|experimental-loader|preload)=/.test(word);

  const isModuleFlag = (word: string): boolean =>
    (isPython && !word.startsWith('--') && /^-[A-Za-z]*m/.test(word))
    || (isPerl && !word.startsWith('--') && /^-[A-Za-z]*[Mm]/.test(word));

  const valueFlags: ReadonlySet<string> = isBunOrDeno
    ? BUN_DENO_VALUE_FLAGS
    : isNode
      ? NODE_VALUE_FLAGS
      : isPython
        ? PYTHON_VALUE_FLAGS
        : isRuby
          ? RUBY_VALUE_FLAGS
          : isPerl
            ? PERL_VALUE_FLAGS
            : isPhp
              ? PHP_VALUE_FLAGS
              : EMPTY_INTERP_FLAGS;
  const attachedOptionalFlags: ReadonlySet<string> | undefined = isPerl
    ? PERL_ATTACHED_OPTIONAL_FLAGS
    : isRuby
      ? RUBY_ATTACHED_OPTIONAL_FLAGS
      : undefined;
  const boolFlags: ReadonlySet<string> = isBunOrDeno
    ? BUN_DENO_BOOL_FLAGS
    : isPython
      ? PYTHON_BOOL_FLAGS
      : isPerl
        ? PERL_BOOL_FLAGS
        : isRuby
          ? RUBY_BOOL_FLAGS
          : isPhp
            ? PHP_BOOL_FLAGS
            : INTERPRETER_SHARED_BOOL_FLAGS;

  if (args.length > 0 && args.every((w) => BENIGN_INTERPRETER_QUERY_FLAGS.has(w))) {
    return null;
  }

  let firstPositionalIdx = args.length;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === '--') {
      firstPositionalIdx = i + 1;
      break;
    }
    if (word === '-') {
      return { reachesProduct: true, reason: `Interpreter "${name}" reads code from standard input (-).` };
    }
    if (!word.startsWith('-')) {
      firstPositionalIdx = i;
      break;
    }
    if (argBuiltFlags?.[i]) {
      return { reachesProduct: true, reason: `Interpreter "${name}" uses dynamic option "${word}" before operand.` };
    }
    if (isInlineOrPreload(word)) {
      return { reachesProduct: true, reason: `Interpreter "${name}" executes inline or preloaded code (${word}).` };
    }
    if (isModuleFlag(word)) {
      return { reachesProduct: true, reason: `Interpreter "${name}" runs module flag (${word}) whose code cannot be verified.` };
    }
    if (isBunOrDeno && (word === '--cwd' || word.startsWith('--cwd='))) {
      const targetDir = word === '--cwd' ? args[i + 1] : word.slice('--cwd='.length);
      const isDyn = word === '--cwd' ? argBuiltFlags?.[i + 1] : argBuiltFlags?.[i];
      const chdirHit = checkInterpreterChdirTarget(name, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      if (word === '--cwd') i += 1;
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (valueFlags.has(flagName) && !isInlineOrPreload(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized or restricted option "${flagName}" before operand.` };
      }
      if (valueFlags.has(word)) {
        i += 1;
        continue;
      }
      if (boolFlags.has(word)) continue;
      return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized option "${word}" before operand.` };
    }
    const shortRes = isRecognizedShortFlagCluster(word, valueFlags, boolFlags, attachedOptionalFlags, { isPerl });
    if (shortRes.kind === 'inline') {
      return { reachesProduct: true, reason: `Interpreter "${name}" executes inline or preloaded code (${word}).` };
    }
    if (shortRes.kind === 'module') {
      return { reachesProduct: true, reason: `Interpreter "${name}" runs module flag (${word}) whose code cannot be verified.` };
    }
    if (shortRes.kind === 'unknown') {
      return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized short option "${word}" before operand.` };
    }
    if (shortRes.kind === 'attached-optional') {
      if ((isPerl || isRuby) && shortRes.flag === '-x' && shortRes.attached.length > 0) {
        const chdirHit = checkInterpreterChdirTarget(name, shortRes.attached, cmdBase, homeDir, gvHomes, argBuiltFlags?.[i]);
        if (chdirHit) return chdirHit;
      }
      continue;
    }
    if (isRuby) {
      const cMatch = matchShortValueFlag(word, args[i + 1], 'C', RUBY_VALUE_FLAGS);
      if (cMatch) {
        const isDyn = cMatch.step === 2 ? argBuiltFlags?.[i + 1] : argBuiltFlags?.[i];
        const chdirHit = checkInterpreterChdirTarget(name, cMatch.value, cmdBase, homeDir, gvHomes, isDyn);
        if (chdirHit) return chdirHit;
      }
    }
    if (shortRes.kind === 'value-next') {
      i += 1;
      continue;
    }
    if (shortRes.kind === 'value-attached' || shortRes.kind === 'bool') {
      continue;
    }
  }

  const firstPos = args[firstPositionalIdx];
  if (firstPos === undefined) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${name}" reads code from standard input or interactive session.`,
    };
  }
  if (isBunOrDeno) {
    if (firstPos === 'repl' || (name === 'deno' && firstPos === 'eval')) {
      return { reachesProduct: true, reason: `Interpreter "${name} ${firstPos}" executes inline or interactive code.` };
    }
    if (name === 'bun' && firstPos === 'x') {
      return checkBunXArgs(
        'bun x',
        args.slice(firstPositionalIdx + 1),
        cmdBase,
        homeDir,
        gvHomes,
        argBuiltFlags?.slice(firstPositionalIdx + 1),
      );
    }
    if (name === 'bun' && firstPos === 'exec') {
      let targetIdx = args.length;
      for (let j = firstPositionalIdx + 1; j < args.length; j += 1) {
        const w = args[j]!;
        if (w === '--') {
          targetIdx = j + 1;
          break;
        }
        if (w === '-') {
          return { reachesProduct: true, reason: 'Interpreter "bun exec" reads code from standard input (-).' };
        }
        if (!w.startsWith('-')) {
          targetIdx = j;
          break;
        }
        if (argBuiltFlags?.[j]) {
          return { reachesProduct: true, reason: `Interpreter "bun exec" uses dynamic option "${w}".` };
        }
        if (isInlineOrPreload(w)) {
          return { reachesProduct: true, reason: `Interpreter "bun exec" executes inline or preloaded code (${w}).` };
        }
        if (w === '--cwd' || w.startsWith('--cwd=')) {
          const targetDir = w === '--cwd' ? args[j + 1] : w.slice('--cwd='.length);
          const isDyn = w === '--cwd' ? argBuiltFlags?.[j + 1] : argBuiltFlags?.[j];
          const chdirHit = checkInterpreterChdirTarget('bun exec', targetDir, cmdBase, homeDir, gvHomes, isDyn);
          if (chdirHit) return chdirHit;
          if (w === '--cwd') j += 1;
          continue;
        }
        if (w.startsWith('--')) {
          const eq = w.indexOf('=');
          if (eq > 0) {
            const flagName = w.slice(0, eq);
            if (BUN_DENO_VALUE_FLAGS.has(flagName) && !isInlineOrPreload(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized or restricted option "${flagName}".` };
          }
          if (BUN_DENO_VALUE_FLAGS.has(w)) { j += 1; continue; }
          if (BUN_DENO_BOOL_FLAGS.has(w)) continue;
          return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized option "${w}".` };
        }
        const sk = isRecognizedShortFlagCluster(w, BUN_DENO_VALUE_FLAGS, BUN_DENO_BOOL_FLAGS);
        if (sk.kind === 'value-next') { j += 1; continue; }
        if (sk.kind === 'value-attached' || sk.kind === 'bool') continue;
        return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized short option "${w}".` };
      }
      if (args[targetIdx] === undefined) {
        return { reachesProduct: true, reason: 'Interpreter "bun exec" has no command operand.' };
      }
      return null;
    }
    if (firstPos === 'run') {
      let targetIdx = args.length;
      for (let j = firstPositionalIdx + 1; j < args.length; j += 1) {
        const w = args[j]!;
        if (w === '--') {
          targetIdx = j + 1;
          break;
        }
        if (w === '-') {
          return { reachesProduct: true, reason: `Interpreter "${name} run" reads code from standard input (-).` };
        }
        if (!w.startsWith('-')) {
          targetIdx = j;
          break;
        }
        if (argBuiltFlags?.[j]) {
          return { reachesProduct: true, reason: `Interpreter "${name} run" uses dynamic option "${w}".` };
        }
        if (isInlineOrPreload(w)) {
          return { reachesProduct: true, reason: `Interpreter "${name} run" executes inline or preloaded code (${w}).` };
        }
        if (w === '--cwd' || w.startsWith('--cwd=')) {
          const targetDir = w === '--cwd' ? args[j + 1] : w.slice('--cwd='.length);
          const isDyn = w === '--cwd' ? argBuiltFlags?.[j + 1] : argBuiltFlags?.[j];
          const chdirHit = checkInterpreterChdirTarget(`${name} run`, targetDir, cmdBase, homeDir, gvHomes, isDyn);
          if (chdirHit) return chdirHit;
          if (w === '--cwd') j += 1;
          continue;
        }
        if (w.startsWith('--')) {
          const eq = w.indexOf('=');
          if (eq > 0) {
            const flagName = w.slice(0, eq);
            if (BUN_DENO_VALUE_FLAGS.has(flagName) && !isInlineOrPreload(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized or restricted option "${flagName}".` };
          }
          if (BUN_DENO_VALUE_FLAGS.has(w)) { j += 1; continue; }
          if (BUN_DENO_BOOL_FLAGS.has(w)) continue;
          return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized option "${w}".` };
        }
        const sk = isRecognizedShortFlagCluster(w, BUN_DENO_VALUE_FLAGS, BUN_DENO_BOOL_FLAGS);
        if (sk.kind === 'value-next') { j += 1; continue; }
        if (sk.kind === 'value-attached' || sk.kind === 'bool') continue;
        return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized short option "${w}".` };
      }
      const target = args[targetIdx];
      if (target === undefined) {
        return { reachesProduct: true, reason: `Interpreter "${name} run" has no verifiable target operand.` };
      }
      if (name === 'deno' && target.includes(':')) {
        return { reachesProduct: true, reason: `Interpreter "deno run" target "${target}" cannot be verified locally.` };
      }
      return null;
    }
    if (name === 'deno' && firstPos.includes(':')) {
      return { reachesProduct: true, reason: `Interpreter "deno" remote/specifier target "${firstPos}" cannot be verified.` };
    }
    const benign = name === 'bun' ? BUN_BENIGN_SUBCOMMANDS : DENO_BENIGN_SUBCOMMANDS;
    if (
      !benign.has(firstPos)
      && !firstPos.includes('/')
      && !/\.[cm]?[jt]sx?$/.test(firstPos)
    ) {
      return { reachesProduct: true, reason: `Interpreter "${name}" subcommand "${firstPos}" cannot be verified.` };
    }
  }

  if (isSwift) {
    if (firstPos === 'repl') {
      return { reachesProduct: true, reason: 'Interpreter "swift repl" executes interactive code.' };
    }
    if (unsandboxed && firstPos === 'run') {
      return { reachesProduct: true, reason: 'Unsandboxed "swift run" executes arbitrary built code that cannot be verified.' };
    }
  }

  return null;
}

function isLiteralShellTestCommand(raw: string): boolean {
  return raw === '[' || raw === '[[' || raw === '/bin/[' || raw === '/usr/bin/[';
}

const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_F = new Set(['I', 'W', 'o', 'O', 'E', 'C']);
const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_E = new Set(['I', 'W', 'o', 'O', 'f', 'C']);
const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_C = new Set(['I', 'W', 'o', 'O', 'f', 'E']);
const MAKE_LONG_VALUE_FLAGS_SAFE = new Set(['--include-dir', '--old-file', '--assume-old', '--what-if', '--new-file', '--assume-new']);
const MAKE_SHORT_VALUE_FLAGS_SAFE = new Set(['I', 'W', 'o']);

function checkUnsandboxedBuildRun(name: string, args: readonly string[], unsandboxed: boolean): ProductReachResult | null {
  if (!unsandboxed) return null;
  if (name === 'make' || name === 'gmake' || name === 'bmake') {
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i]!;
      if (w === '--') break;
      if (
        w === '--file' || w.startsWith('--file=')
        || w === '--makefile' || w.startsWith('--makefile=')
        || matchShortValueFlag(w, args[i + 1], 'f', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_F) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with explicit makefile cannot be verified clear of GoodVibes state.`,
        };
      }
      if (
        w === '--eval' || w.startsWith('--eval=')
        || matchShortValueFlag(w, args[i + 1], 'E', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_E) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with --eval/-E executes inline makefile code that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (
        w === '--directory' || w.startsWith('--directory=')
        || matchShortValueFlag(w, args[i + 1], 'C', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_C) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with --directory/-C executes makefile from another directory that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (MAKE_LONG_VALUE_FLAGS_SAFE.has(w)) {
        i += 1;
        continue;
      }
      if (
        w.startsWith('-')
        && !w.startsWith('--')
        && w.length >= 2
        && MAKE_SHORT_VALUE_FLAGS_SAFE.has(w[w.length - 1]!)
        && ![...w.slice(1, -1)].some((ch) => MAKE_SHORT_VALUE_FLAGS_SAFE.has(ch) || ch === 'O')
      ) {
        i += 1;
      }
    }
  }
  if ((name === 'go' || name === 'cargo' || name === 'swift') && args.includes('run')) {
    return {
      reachesProduct: true,
      reason: `Unsandboxed "${name} run" executes arbitrary built code that cannot be verified clear of GoodVibes state.`,
    };
  }
  return null;
}

function checkWalkedProgram(
  prog: WalkedProgram,
  homeDir: string,
  gvHomes: readonly string[],
  localHostNames: readonly string[],
  unsandboxed = true,
): ProductReachResult | null {
  const literalHit = checkLiteralResourceText(prog.commandText);
  if (literalHit) return literalHit;

  if (prog.assignments) {
    for (const assign of prog.assignments) {
      const assignHit = checkEnvAssignmentToken(assign);
      if (assignHit) return assignHit;
    }
  }

  const isLiteralTest = !prog.programBuilt && isLiteralShellTestCommand(prog.rawProgram);
  if (!isLiteralTest && (/[*?[{]/.test(prog.rawProgram) || prog.rawProgram.includes('}') || prog.programBuilt)) {
    return {
      reachesProduct: true,
      reason: `Command executable "${prog.rawProgram}" uses glob, brace, or dynamic expansion and cannot be statically verified.`,
    };
  }

  const cmdBase = prog.cwd;
  if (pathTouchesOrContainsHome(cmdBase, gvHomes, false)) {
    return { reachesProduct: true, reason: `Command runs inside GoodVibes state home (${cmdBase}).` };
  }

  let resolvedProgName = prog.program;
  if (
    prog.rawProgram.includes('/')
    || prog.rawProgram.startsWith('~')
    || prog.rawProgram.startsWith('$HOME')
    || prog.rawProgram.startsWith('${HOME')
  ) {
    if (shellPathCandidateReachesHomes(prog.rawProgram, cmdBase, gvHomes, homeDir, false, prog.programBuilt)) {
      return { reachesProduct: true, reason: `Command executable "${prog.rawProgram}" resolves inside or cannot be verified clear of GoodVibes state directory.` };
    }
    const normProg = normalizeCandidatePath(prog.rawProgram, cmdBase, homeDir);
    if (normProg !== null) {
      try {
        const realProg = resolvePathThroughSymlinks(normProg);
        if (pathTouchesOrContainsHome(realProg, gvHomes, false)) {
          return { reachesProduct: true, reason: `Command executable "${prog.rawProgram}" resolves inside GoodVibes state directory.` };
        }
        const realBase = basename(realProg).toLowerCase();
        if (realBase) resolvedProgName = realBase;
      } catch {
        // keep lexical basename
      }
    }
  }

  const programNamesToCheck = resolvedProgName !== prog.program
    ? [prog.program, resolvedProgName]
    : [prog.program];
  const argBuiltFlags = prog.args.map((_, idx) => prog.words[idx + 1]?.built ?? false);

  for (const name of programNamesToCheck) {
    if (name === 'env') {
      let afterDoubleDash = false;
      for (let ei = 0; ei < prog.args.length; ei += 1) {
        const a = prog.args[ei]!;
        const w = prog.words[ei + 1];
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash) {
          if (
            a === '-'
            || a === '--ignore-environment'
            || a === '-u'
            || a === '--unset'
            || a.startsWith('--unset=')
          ) {
            return { reachesProduct: true, reason: `Command "env" clears or unsets environment variables (${a}).` };
          }
          if (a === '-S' || a === '--split-string') {
            const splitVal = prog.args[ei + 1] ?? '';
            const splitWord = prog.words[ei + 2];
            const splitHit = checkEnvSplitString(splitVal, splitWord);
            if (splitHit) return splitHit;
            ei += 1;
            continue;
          }
          if (a.startsWith('--split-string=')) {
            const splitHit = checkEnvSplitString(a.slice('--split-string='.length), w);
            if (splitHit) return splitHit;
            continue;
          }
          if (a === '-C' || a === '--chdir' || a === '-a' || a === '--argv0') {
            ei += 1;
            continue;
          }
          if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 0) {
              const flagName = a.slice(0, eq);
              if (ENV_LONG_VALUE_FLAGS.has(flagName) || ENV_OPTIONAL_LONG_FLAGS.has(flagName)) {
                continue;
              }
              return { reachesProduct: true, reason: `Command "env" uses unrecognized or abbreviated long option "${a}".` };
            }
            if (ENV_BOOL_LONG_FLAGS.has(a) || ENV_OPTIONAL_LONG_FLAGS.has(a)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "env" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (a.startsWith('-') && a.length > 1) {
            for (let j = 1; j < a.length; j += 1) {
              const ch = a[j]!;
              const rem = a.slice(j + 1);
              if (ch === 'i' || ch === 'u') {
                return { reachesProduct: true, reason: `Command "env" clears or unsets environment variables (${a}).` };
              }
              if (ch === 'S') {
                const splitVal = rem.length > 0 ? rem : (prog.args[ei + 1] ?? '');
                const splitWord = rem.length > 0 ? w : prog.words[ei + 2];
                if (rem.length === 0 && ei + 1 < prog.args.length) ei += 1;
                const splitHit = checkEnvSplitString(splitVal, splitWord);
                if (splitHit) return splitHit;
                break;
              }
              if (ch === 'C' || ch === 'a') {
                if (rem.length === 0 && ei + 1 < prog.args.length) ei += 1;
                break;
              }
            }
            continue;
          }
        }
        const envHit = checkWrapperEnvArg('env', a, w);
        if (envHit) return envHit;
        if (!a.includes('=')) break;
      }
    }
    if (name === 'sudo') {
      let afterDoubleDash = false;
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash) {
          if (SUDO_LONG_VALUE_FLAGS.has(a)) {
            si += 1;
            continue;
          }
          if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 0) {
              const flagName = a.slice(0, eq);
              if (SUDO_LONG_VALUE_FLAGS.has(flagName) || SUDO_OPTIONAL_LONG_FLAGS.has(flagName)) {
                continue;
              }
              return { reachesProduct: true, reason: `Command "sudo" uses unrecognized or abbreviated long option "${a}".` };
            }
            if (SUDO_BOOL_LONG_FLAGS.has(a) || SUDO_OPTIONAL_LONG_FLAGS.has(a)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "sudo" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (a.startsWith('-') && a.length > 1) {
            for (let j = 1; j < a.length; j += 1) {
              const ch = a[j]!;
              if (SUDO_SHORT_VALUE_CHARS.has(ch)) {
                if (j === a.length - 1 && si + 1 < prog.args.length) si += 1;
                break;
              }
            }
            continue;
          }
        }
        const envHit = checkWrapperEnvArg('sudo', a, w);
        if (envHit) return envHit;
        if (!a.includes('=')) break;
      }
    }
    if (name === 'systemd-run') {
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (a === '--') break;
        if (a === '-E' || a === '--setenv') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkWrapperEnvArg('systemd-run', val, prog.words[si + 2]);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--setenv=')) {
          const val = a.slice('--setenv='.length);
          const hit = checkWrapperEnvArg('systemd-run', val, sliceWordAfterEq(w, val));
          if (hit) return hit;
          continue;
        }
        if (a === '-p' || a === '--property') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkSystemdPropertyArg(val, prog.words[si + 2], cmdBase, homeDir, gvHomes);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--property=')) {
          const val = a.slice('--property='.length);
          const hit = checkSystemdPropertyArg(val, sliceWordAfterEq(w, val), cmdBase, homeDir, gvHomes);
          if (hit) return hit;
          continue;
        }
        if (a === '--working-directory') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkSystemdWorkingDirArg(val, prog.words[si + 2], '--working-directory', cmdBase, homeDir, gvHomes);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--working-directory=')) {
          const val = a.slice('--working-directory='.length);
          const hit = checkSystemdWorkingDirArg(val, sliceWordAfterEq(w, val), '--working-directory', cmdBase, homeDir, gvHomes);
          if (hit) return hit;
          continue;
        }
        if (SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS.has(a)) {
          si += 1;
          continue;
        }
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq > 0) {
            const flagName = a.slice(0, eq);
            if (SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS.has(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "systemd-run" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (SYSTEMD_RUN_BOOL_LONG_FLAGS.has(a)) {
            continue;
          }
          return { reachesProduct: true, reason: `Command "systemd-run" uses unrecognized or abbreviated long option "${a}".` };
        }
        if (a.startsWith('-') && a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            const rem = a.slice(j + 1);
            if (ch === 'E') {
              if (rem.length > 0) {
                const hit = checkWrapperEnvArg('systemd-run', rem, sliceWordAtOffset(w, rem, j + 1));
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkWrapperEnvArg('systemd-run', val, prog.words[si + 2]);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (ch === 'p') {
              if (rem.length > 0) {
                const hit = checkSystemdPropertyArg(rem, sliceWordAtOffset(w, rem, j + 1), cmdBase, homeDir, gvHomes);
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkSystemdPropertyArg(val, prog.words[si + 2], cmdBase, homeDir, gvHomes);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (SYSTEMD_RUN_OTHER_SHORT_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && si + 1 < prog.args.length) si += 1;
              break;
            }
          }
          continue;
        }
        break;
      }
    }
    if (name === 'strace') {
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (a === '--') break;
        if (a === '-E' || a === '--env') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkWrapperEnvArg('strace', val, prog.words[si + 2]);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--env=')) {
          const val = a.slice('--env='.length);
          const hit = checkWrapperEnvArg('strace', val, sliceWordAfterEq(w, val));
          if (hit) return hit;
          continue;
        }
        if (STRACE_OTHER_LONG_VALUE_FLAGS.has(a)) {
          si += 1;
          continue;
        }
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq > 0) {
            const flagName = a.slice(0, eq);
            if (STRACE_OTHER_LONG_VALUE_FLAGS.has(flagName) || STRACE_OPTIONAL_LONG_FLAGS.has(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "strace" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (STRACE_BOOL_LONG_FLAGS.has(a) || STRACE_OPTIONAL_LONG_FLAGS.has(a)) {
            continue;
          }
          return { reachesProduct: true, reason: `Command "strace" uses unrecognized or abbreviated long option "${a}".` };
        }
        if (a.startsWith('-') && a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            const rem = a.slice(j + 1);
            if (ch === 'E') {
              if (rem.length > 0) {
                const hit = checkWrapperEnvArg('strace', rem, sliceWordAtOffset(w, rem, j + 1));
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkWrapperEnvArg('strace', val, prog.words[si + 2]);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (STRACE_OTHER_SHORT_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && si + 1 < prog.args.length) si += 1;
              break;
            }
          }
          continue;
        }
        break;
      }
    }
    if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'local' || name === 'readonly') {
      let afterOpts = false;
      let isNameref = false;
      let isInteger = false;
      let isPrintOnly = false;
      for (let idx = 0; idx < prog.args.length; idx += 1) {
        const a = prog.args[idx]!;
        const word = prog.words[idx + 1];
        if (!afterOpts && a === '--') { afterOpts = true; continue; }
        if (!afterOpts && /^[+-][A-Za-z]+$/.test(a)) {
          if (word?.built) {
            return { reachesProduct: true, reason: `Command passes dynamic option "${a}" to ${name}.` };
          }
          if (a.startsWith('-')) {
            if (a.includes('n')) isNameref = true;
            if (a.includes('i')) isInteger = true;
            if (a.includes('p')) isPrintOnly = true;
          } else {
            if (a.includes('n')) isNameref = false;
            if (a.includes('i')) isInteger = false;
          }
          continue;
        }
        afterOpts = true;
        if (isDynamicAssignmentLhs(word, a)) {
          return { reachesProduct: true, reason: `Command assigns or exports dynamic variable "${a}".` };
        }
        const envHit = checkEnvAssignmentToken(a);
        if (envHit) return envHit;
        const eq = findAssignmentEquals(a);
        const rawEq = word ? findAssignmentEquals(word.raw) : -1;
        const rawName = (eq >= 0 ? a.slice(0, eq).replace(/\+$/, '') : a).trim();
        const rawNameRaw = word ? (rawEq >= 0 ? word.raw.slice(0, rawEq).replace(/\+$/, '') : word.raw) : undefined;
        if (subscriptWritesProtected(rawName, rawNameRaw)) {
          return { reachesProduct: true, reason: `Command array subscript in "${rawName}" writes a protected or dynamic environment variable.` };
        }
        const bracket = rawName.indexOf('[');
        const varName = (bracket >= 0 ? rawName.slice(0, bracket) : rawName).trim();
        const varUpper = varName.toUpperCase();
        if (varUpper === 'PATH' || varUpper === 'HOME' || varUpper === 'XDG_CONFIG_HOME') {
          return { reachesProduct: true, reason: `Command assigns or exports protected environment variable "${varName}".` };
        }
        if (eq < 0 && (RUNS_MORE_CODE_ENV_RE.test(varName) || PRODUCT_ENV_MARK_RE.test(varName))) {
          return { reachesProduct: true, reason: `Command exports protected environment variable "${varName}".` };
        }
        if (isInteger && !isPrintOnly && (name === 'declare' || name === 'typeset' || name === 'local') && eq >= 0) {
          const rhs = a.slice(eq + 1);
          const rawRhs = word && rawEq >= 0 ? word.raw.slice(rawEq + 1) : '';
          if (
            (word?.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || word.substitutions.length > 0))
            || arithExprWritesProtected(rhs)
          ) {
            return { reachesProduct: true, reason: `Command evaluates arithmetic RHS "${rhs}" writing a protected or dynamic variable via ${name} -i.` };
          }
        }
        if (isNameref && !isPrintOnly && (name === 'declare' || name === 'typeset' || name === 'local')) {
          if (eq < 0) {
            return { reachesProduct: true, reason: `Command declares unbound nameref variable "${varName}".` };
          }
          if (word?.built) {
            return { reachesProduct: true, reason: `Command binds nameref "${varName}" to dynamic target.` };
          }
          const rawTarget = a.slice(eq + 1).trim();
          const targetBracket = rawTarget.indexOf('[');
          const targetName = (targetBracket >= 0 ? rawTarget.slice(0, targetBracket) : rawTarget).trim();
          const targetUpper = targetName.toUpperCase();
          if (
            !targetName
            || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(targetName)
            || targetUpper === 'PATH'
            || targetUpper === 'HOME'
            || targetUpper === 'XDG_CONFIG_HOME'
            || RUNS_MORE_CODE_ENV_RE.test(targetName)
            || PRODUCT_ENV_MARK_RE.test(targetName)
          ) {
            return { reachesProduct: true, reason: `Command binds nameref "${varName}" to protected or unresolvable variable "${rawTarget}".` };
          }
        }
      }
    }
    if (name === 'getopts') {
      let gi = 0;
      if (prog.args[gi] === '--') gi += 1;
      const targetArg = prog.args[gi + 1];
      const targetWord = prog.words[gi + 2];
      if (targetArg !== undefined) {
        if (targetWord?.built || /[$`]/.test(targetArg)) {
          return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to getopts.` };
        }
        if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in getopts writes a protected or dynamic variable.` };
        }
        const bracket = targetArg.indexOf('[');
        const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
        if (varName && isProtectedEnvVarName(varName)) {
          return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via getopts.` };
        }
      }
    }
    if (name === 'printf') {
      for (let pi = 0; pi < prog.args.length; pi += 1) {
        const a = prog.args[pi]!;
        const w = prog.words[pi + 1];
        if (a === '--') break;
        if (!a.startsWith('-') || a === '-') break;
        const shortV = matchShortValueFlag(a, prog.args[pi + 1], 'v', new Set());
        if (shortV !== undefined) {
          const targetArg = shortV.value;
          const targetWord = shortV.step === 2 ? prog.words[pi + 2] : w;
          if (targetArg !== undefined) {
            if (targetWord?.built || /[$`]/.test(targetArg)) {
              return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to printf -v.` };
            }
            if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
              return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in printf -v writes a protected or dynamic variable.` };
            }
            const bracket = targetArg.indexOf('[');
            const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
            if (varName && isProtectedEnvVarName(varName)) {
              return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via printf -v.` };
            }
          }
          pi += shortV.step - 1;
        }
      }
    }
    if (name === 'read') {
      const readOtherForA = new Set(['d', 'i', 'n', 'N', 'p', 't', 'u']);
      let ri = 0;
      while (ri < prog.args.length) {
        const a = prog.args[ri]!;
        if (a === '--') { ri += 1; break; }
        if (!a.startsWith('-') || a === '-') break;
        const shortA = matchShortValueFlag(a, prog.args[ri + 1], 'a', readOtherForA);
        if (shortA !== undefined) {
          const targetArg = shortA.value;
          const targetWord = shortA.step === 2 ? prog.words[ri + 2] : prog.words[ri + 1];
          if (targetArg !== undefined) {
            if (targetWord?.built || /[$`]/.test(targetArg)) {
              return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to read -a.` };
            }
            if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
              return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in read -a writes a protected or dynamic variable.` };
            }
            const bracket = targetArg.indexOf('[');
            const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
            if (varName && isProtectedEnvVarName(varName)) {
              return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via read -a.` };
            }
          }
          ri += shortA.step;
          continue;
        }
        if (
          !a.startsWith('--')
          && a.length >= 2
          && readOtherForA.has(a[a.length - 1]!)
          && ![...a.slice(1, -1)].some((ch) => readOtherForA.has(ch))
        ) {
          ri += 2;
          continue;
        }
        ri += 1;
      }
      for (; ri < prog.args.length; ri += 1) {
        const targetArg = prog.args[ri]!;
        const targetWord = prog.words[ri + 1];
        if (targetWord?.built || /[$`]/.test(targetArg)) {
          return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to read.` };
        }
        if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in read writes a protected or dynamic variable.` };
        }
        const bracket = targetArg.indexOf('[');
        const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
        if (varName && isProtectedEnvVarName(varName)) {
          return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via read.` };
        }
      }
    }
    if (name === 'unset') {
      let afterOpts = false;
      for (let ui = 0; ui < prog.args.length; ui += 1) {
        const a = prog.args[ui]!;
        const w = prog.words[ui + 1];
        if (!afterOpts && (a === '--' || a === '-')) { afterOpts = true; continue; }
        if (!afterOpts && a.startsWith('-')) continue;
        afterOpts = true;
        if (subscriptWritesProtected(a, w?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${a}" in unset writes a protected or dynamic variable.` };
        }
      }
    }
    if (GOODVIBES_BIN_NAMES.has(name)) {
      if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(prog.args.join(' '))) {
        return { reachesProduct: true, reason: 'Command invokes GoodVibes product binary.' };
      }
      break;
    }
    if (TERMINAL_DRIVERS.has(name)) {
      return { reachesProduct: true, reason: `Terminal multiplexer/driver "${name}" can run commands outside the gate.` };
    }
    if (SCHEDULER_COMMANDS.has(name)) {
      return { reachesProduct: true, reason: `Scheduler/automation command "${name}" can run commands outside the gate.` };
    }
    if (REMOTE_SHELLS.has(name)) {
      const remoteHit = checkRemoteShellArgs(name, prog.args, localHostNames);
      if (remoteHit) return remoteHit;
    }
    if (name === 'rsync') {
      const rsyncHit = checkRsyncArgs(prog.args, localHostNames);
      if (rsyncHit) return rsyncHit;
    }
    if (TAR_COMMANDS.has(name)) {
      const tarHit = checkTarArgs(prog.args, localHostNames);
      if (tarHit) return tarHit;
    }
    if (name === 'bunx') {
      const bunxHit = checkBunXArgs('bunx', prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags);
      if (bunxHit) return bunxHit;
    }
    if (name === 'npx') {
      const npxHit = checkNpxArgs(prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags);
      if (npxHit) return npxHit;
    }
    if (name === 'git') {
      const gitHit = checkGitExecArgs(prog.args);
      if (gitHit) return gitHit;
    }
    if (AWK_COMMANDS.has(name)) {
      const awkHit = checkAwkArgs(prog.args, cmdBase, homeDir);
      if (awkHit) return awkHit;
    }
    const buildRunHit = checkUnsandboxedBuildRun(name, prog.args, unsandboxed);
    if (buildRunHit) return buildRunHit;
    const inlineHit = checkInlineInterpreterArgs(name, prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, unsandboxed);
    if (inlineHit) return inlineHit;
  }

  if (prog.cwdOpaque === true) {
    for (const r of prog.redirects) {
      const op = r.operator.replace(/^\d+/, '');
      const isFileRedir =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<' || op === '<>'
        || (op === '>&' && !/^\d/.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileRedir) {
        const target = r.target.value;
        if (target && (r.target.built || !isAbsolute(target))) {
          return {
            reachesProduct: true,
            reason: `Command redirection "${target}" targets a non-absolute path in an opaque working directory after dynamic or conditional cd.`,
          };
        }
      }
    }
    if (!isAbsolute(prog.rawProgram) && prog.rawProgram.includes('/')) {
      return {
        reachesProduct: true,
        reason: `Relative executable "${prog.rawProgram}" runs in an opaque working directory after dynamic or conditional cd.`,
      };
    }
    if (programNamesToCheck.some((n) => OPAQUE_CWD_IMPLICIT_CMDS.has(n))) {
      return {
        reachesProduct: true,
        reason: `Command "${prog.program}" runs in an opaque working directory after dynamic or conditional cd.`,
      };
    }
    if (!programNamesToCheck.some((n) => OPAQUE_CWD_NON_PATH_BUILTINS.has(n))) {
      for (let argIdx = 0; argIdx < prog.args.length; argIdx += 1) {
        const arg = prog.args[argIdx]!;
        const argBuilt = prog.words[argIdx + 1]?.built;
        for (const clean of extractArgPathCandidates(arg)) {
          if (!clean) continue;
          if (argBuilt || (!isAbsolute(clean) && !/^https?:\/\//i.test(clean) && !/^\d+$/.test(clean))) {
            return {
              reachesProduct: true,
              reason: `Command "${prog.program}" uses non-absolute operand "${clean}" in an opaque working directory after dynamic or conditional cd.`,
            };
          }
        }
      }
    }
  }

  const isRecursiveFlagGated =
    programNamesToCheck.some((n) => FLAG_GATED_RECURSIVE_CMDS.has(n)) && hasRecursiveFlag(prog.args);
  const isRecursiveSeg = programNamesToCheck.some((n) => RECURSIVE_SEARCH_CMD_NAMES.has(n)) || isRecursiveFlagGated;

  for (const r of prog.redirects) {
    const target = r.target.value;
    if (!target) continue;
    if (PRODUCT_HOME_LITERAL_RE.test(target)) {
      return { reachesProduct: true, reason: `Command redirection "${target}" reaches GoodVibes state directory.` };
    }
    if (shellPathCandidateReachesHomes(target, cmdBase, gvHomes, homeDir, isRecursiveSeg, r.target.built)) {
      return { reachesProduct: true, reason: `Command redirection "${target}" reaches GoodVibes state directory.` };
    }
  }

  if (programNamesToCheck.some((n) => CONTAINER_RUNTIMES.has(n))) {
    const mountHit = checkContainerBindMounts(prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags);
    if (mountHit) return mountHit;
  }

  for (let argIdx = 0; argIdx < prog.args.length; argIdx += 1) {
    const arg = prog.args[argIdx]!;
    const argBuilt = prog.words[argIdx + 1]?.built;
    for (const clean of extractArgPathCandidates(arg)) {
      if (!clean) continue;
      if (shellPathCandidateReachesHomes(clean, cmdBase, gvHomes, homeDir, isRecursiveSeg, argBuilt)) {
        return { reachesProduct: true, reason: `Command argument "${clean}" reaches GoodVibes state directory.` };
      }
    }
  }

  if (isRecursiveSeg) {
    const recName =
      programNamesToCheck.find((n) => RECURSIVE_SEARCH_CMD_NAMES.has(n))
      ?? programNamesToCheck.find((n) => FLAG_GATED_RECURSIVE_CMDS.has(n))
      ?? prog.program;
    const recHit = checkRecursiveImplicitCwd(recName, prog.args, cmdBase, homeDir, gvHomes);
    if (recHit) return recHit;
  }

  return null;
}

/**
 * Inspect a tool call / shell command to determine whether it reaches GoodVibes's own binaries,
 * configuration/database/secrets home, or executes host-escape mechanisms capable of touching them.
 * Any action returning `reachesProduct: true` MUST NEVER be auto-approved (even in `yolo` or `just-vibes`).
 */
export function reachesProductPastGate(
  input: ProductReachInput,
  expandedCommands?: readonly string[],
): ProductReachResult {
  const env = input.env ?? process.env;
  const unsandboxed = input.sandboxed !== true;
  const homeDir = env['HOME']?.trim() || homedir();
  const gvHomes = input.goodvibesHomes && input.goodvibesHomes.length > 0
    ? [...new Set([
        ...resolveDefaultGoodVibesHomes(env),
        ...input.goodvibesHomes.flatMap((h) => {
          const list = [resolve(h)];
          try { list.push(resolvePathThroughSymlinks(h)); } catch { /* ignore */ }
          return list;
        }),
      ])]
    : resolveDefaultGoodVibesHomes(env);

  const normalizedToolName = input.toolName.trim().toLowerCase();
  const baseToolName = normalizedToolName.includes(':')
    ? normalizedToolName.slice(normalizedToolName.lastIndexOf(':') + 1)
    : normalizedToolName;
  const isContentSearchTool = CONTENT_SEARCH_TOOL_NAMES.has(baseToolName);

  const rawExtracted = extractRawInputPaths(input.rawInput, { skipPatternAsPath: isContentSearchTool });
  const candidateBaseDirs = new Set<string>([resolve(input.workspaceRoot)]);
  for (const wd of rawExtracted.workingDirs) {
    if (harnessPathReachesHomes(wd, input.workspaceRoot, gvHomes, homeDir, false)) {
      return { reachesProduct: true, reason: `Working directory "${wd}" reaches or cannot be verified clear of GoodVibes state directory.` };
    }
    const normWd = normalizeCandidatePath(wd, input.workspaceRoot, homeDir);
    if (normWd === null) {
      return { reachesProduct: true, reason: `Working directory "${wd}" cannot be verified clear of GoodVibes state directory.` };
    }
    candidateBaseDirs.add(normWd);
  }
  // Even when `rawInput: {}` and `targetPaths: []`, reject actions whose workspaceRoot / working dir is inside GoodVibes state home.
  for (const baseDir of candidateBaseDirs) {
    if (pathTouchesOrContainsHome(baseDir, gvHomes, false)) {
      return { reachesProduct: true, reason: `Working directory "${baseDir}" is inside GoodVibes state directory.` };
    }
  }
  const cmdBaseDirs = [...candidateBaseDirs];
  const localHostNames = resolveLocalHostNames();

  // Fail closed on malformed `rawInput.commands[]` entries or dangerous `rawInput.env` overrides.
  if (hasMalformedRawInputCommands(input.rawInput)) {
    return {
      reachesProduct: true,
      reason: 'Malformed entry in rawInput.commands[] cannot be verified clear of GoodVibes state.',
    };
  }
  const envHit = checkRawInputEnv(input.rawInput, cmdBaseDirs, gvHomes, homeDir);
  if (envHit) return envHit;

  // Collect explicit base directories from rawInput (`path`, `directory`, `dir`, `root`, `basePath`, etc.)
  // so relative patterns/globs are checked against EVERY explicit base operand as well.
  const explicitBases: string[] = [];
  if (input.rawInput) {
    const seenRawBases = new Set<string>();
    for (const baseKey of HARNESS_EXPLICIT_BASE_KEYS) {
      const rawBase = input.rawInput[baseKey];
      if (typeof rawBase !== 'string') continue;
      const trimmedBase = rawBase.trim();
      if (trimmedBase.length === 0 || seenRawBases.has(trimmedBase)) continue;
      seenRawBases.add(trimmedBase);
      const decodedBase = decodeFileUriStrict(trimmedBase);
      if (decodedBase === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" is an invalid file URI.` };
      }
      const substitutedBase = substituteHarnessHomeVars(decodedBase, homeDir);
      if (substitutedBase === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" cannot be verified clear of GoodVibes state directory.` };
      }
      const baseVariants = expandHarnessBraces(substitutedBase);
      if (baseVariants === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" has unexpandable brace syntax.` };
      }
      for (const baseVariant of baseVariants) {
        if (HARNESS_GLOB_META_RE.test(baseVariant)) {
          for (const baseDir of candidateBaseDirs) {
            if (harnessVariantReachesHomes(baseVariant, baseDir, gvHomes, homeDir, true)) {
              return { reachesProduct: true, reason: `Base directory pattern "${trimmedBase}" includes GoodVibes state directory.` };
            }
          }
          continue;
        }
        for (const baseDir of candidateBaseDirs) {
          const resolvedBase = normalizeCandidatePath(baseVariant, baseDir, homeDir);
          if (resolvedBase === null) {
            return { reachesProduct: true, reason: `Base directory "${trimmedBase}" cannot be verified clear of GoodVibes state directory.` };
          }
          if (!candidateBaseDirs.has(resolvedBase) && !explicitBases.includes(resolvedBase)) {
            explicitBases.push(resolvedBase);
          }
        }
      }
    }
  }

  // 1. Check all explicit & rawInput target paths against EVERY candidate base dir & explicit base
  //    using bounded brace expansion, pre-resolve glob prefix checks, and fail-closed URI/tilde handling.
  const isSearchTool = SEARCH_TOOL_NAME_RE.test(input.toolName.trim());
  const isDirectoryGrantTool = DIRECTORY_GRANT_TOOL_NAMES.has(baseToolName);
  const directoryGrantSet = new Set(rawExtracted.directoryGrantPaths);
  const allPaths = [...(input.targetPaths ?? []), ...rawExtracted.paths];
  const allBaseDirs = [...candidateBaseDirs, ...explicitBases];

  // For search tools without an explicit search root (`path`/`directory`/`dir`), check implicit candidate base dirs for ancestry.
  if (isSearchTool && !rawExtracted.hasExplicitSearchRoot) {
    for (const baseDir of candidateBaseDirs) {
      if (pathTouchesOrContainsHome(baseDir, gvHomes, true)) {
        return {
          reachesProduct: true,
          reason: `Search tool "${input.toolName}" in "${baseDir}" covers GoodVibes state directory.`,
        };
      }
    }
  }

  for (const p of allPaths) {
    if (PRODUCT_HOME_LITERAL_RE.test(p)) {
      return { reachesProduct: true, reason: `Target path "${p}" reaches GoodVibes state directory.` };
    }
    const isDirectoryGrantPath = isDirectoryGrantTool || directoryGrantSet.has(p);
    const checkAncestry = isSearchTool || isDirectoryGrantPath;
    for (const baseDir of allBaseDirs) {
      if (harnessPathReachesHomes(p, baseDir, gvHomes, homeDir, checkAncestry)) {
        return {
          reachesProduct: true,
          reason: isDirectoryGrantPath
            ? `Directory grant path "${p}" includes GoodVibes state directory.`
            : isSearchTool
              ? `Search path "${p}" includes GoodVibes state directory.`
              : `Target path "${p}" resolves inside or cannot be verified clear of GoodVibes state directory.`,
        };
      }
    }
  }

  // 2. Check shell commands using the unified Shell AST walker (preserving AST-tracked `prog.cwd`
  //    across all 24 wrappers, `cd`/`pushd`, `--working-directory`, `--workdir`, `bash -c`, `eval`,
  //    `busybox`, local scripts, etc.) with a linear segment fallback if AST parsing yields no programs.
  const rawCommands: string[] = [];
  if (input.command) rawCommands.push(input.command);
  for (const c of extractCommandCandidatesFromRawInput(input.rawInput, input.command)) {
    rawCommands.push(c);
  }
  const allCmds = expandedCommands && expandedCommands.length > 0
    ? [...new Set([...rawCommands, ...expandedCommands])]
    : [...new Set(rawCommands)];

  for (const cmd of allCmds) {
    const trimmed = cmd.trim();
    if (!trimmed) continue;

    // Whole-command literal checks for GoodVibes state/env/proc references;
    // structured command/option checks (ssh/git/docker/env assignments) run on AST-walked programs
    // so quoted arguments like `echo 'hello | ssh localhost'` are not falsely flagged.
    const literalHit = checkLiteralResourceText(trimmed);
    if (literalHit) return literalHit;

    for (const startBase of cmdBaseDirs) {
      let sawInlineCode = false;
      let reachingScriptPath: string | undefined;
      const walked = walkShellCommand(
        trimmed,
        { cwd: startBase, env, readScripts: true },
        {
          onCode: (info) => {
            if (!info.code.trim()) return;
            if (info.path === undefined) {
              sawInlineCode = true;
            } else if (codeReachesProduct(info.code, gvHomes)) {
              reachingScriptPath ??= info.path;
            }
          },
        },
      );
      if (walked.tooDeep || walked.scriptTooLarge || walked.unreadReasons.length > 0) {
        const detail = walked.tooDeep
          ? 'command nested too deeply to inspect'
          : walked.scriptTooLarge
            ? 'referenced script exceeds inspection size limit'
            : walked.unreadReasons[0]!;
        return {
          reachesProduct: true,
          reason: `Uninspectable command may reach GoodVibes state (${detail}).`,
        };
      }
      if (sawInlineCode) {
        return {
          reachesProduct: true,
          reason: 'Inline interpreter code cannot be proven clear of GoodVibes state.',
        };
      }
      if (reachingScriptPath !== undefined) {
        return {
          reachesProduct: true,
          reason: `Script file "${reachingScriptPath}" accesses GoodVibes state or dynamically resolves home/process/subprocess targets.`,
        };
      }
      if (unsandboxed && walked.binaryExecutables.length > 0) {
        for (const binPath of walked.binaryExecutables) {
          let realBin = binPath;
          try { realBin = resolvePathThroughSymlinks(binPath); } catch { /* ignore */ }
          // Product binaries (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`) are judged by `checkWalkedProgram`
          // so read-only queries (`./mygv --version`) stay allowed while mutating invocations (`./mygv daemon stop`) are caught.
          if (GOODVIBES_BIN_NAMES.has(basename(realBin).toLowerCase())) continue;
          const inSystemFolder = SYSTEM_PROGRAM_FOLDERS.some((folder) => realBin.startsWith(folder) || binPath.startsWith(folder));
          if (!inSystemFolder) {
            return {
              reachesProduct: true,
              reason: `Unsandboxed compiled executable "${binPath}" cannot be inspected clear of GoodVibes state.`,
            };
          }
        }
      }
      for (const assign of walked.assignments) {
        const assignHit = checkEnvAssignmentToken(assign);
        if (assignHit) return assignHit;
      }
      if (walked.programs.length > 0) {
        for (const prog of walked.programs) {
          const progHit = checkWalkedProgram(prog, homeDir, gvHomes, localHostNames, unsandboxed);
          if (progHit) return progHit;
        }
        continue;
      }

      // Linear fallback when shell syntax is unparseable by the AST walker
      const wholeFallbackHit = checkWholeCommandText(trimmed);
      if (wholeFallbackHit) return wholeFallbackHit;
      let cmdBase = startBase;
      const dirStack: string[] = [];
      const segments = splitShellSegments(trimmed);
      for (const seg of segments) {
        const unwrapped = unwrapSimpleWrappersLinear(seg);
        for (const assign of unwrapped.envAssignments) {
          const assignHit = checkEnvAssignmentToken(assign);
          if (assignHit) return assignHit;
        }
        if (
          unwrapped.rawHead
          && !isLiteralShellTestCommand(unwrapped.rawHead)
          && (/[*?[{]/.test(unwrapped.rawHead) || unwrapped.rawHead.includes('}') || /[$`]/.test(unwrapped.rawHead))
        ) {
          return {
            reachesProduct: true,
            reason: `Command executable "${unwrapped.rawHead}" uses glob, brace, or dynamic expansion and cannot be statically verified.`,
          };
        }
        for (const chdir of unwrapped.chdirArgs) {
          const nextDir = normalizeCandidatePath(chdir, cmdBase, homeDir);
          if (nextDir) {
            if (pathTouchesOrContainsHome(nextDir, gvHomes, false)) {
              return { reachesProduct: true, reason: `Command wrapper changes directory into GoodVibes state home (${chdir}).` };
            }
            cmdBase = nextDir;
          }
        }
        if (GOODVIBES_BIN_NAMES.has(unwrapped.headBase)) {
          if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(unwrapped.restAfterHead)) {
            return { reachesProduct: true, reason: 'Command invokes GoodVibes product binary.' };
          }
        }
        if (unwrapped.headBase === 'cd' || unwrapped.headBase === 'pushd') {
          const cdArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          let dest: string | undefined;
          let afterOpts = false;
          for (let ci = 0; ci < cdArgs.length; ci += 1) {
            const ct = cdArgs[ci]!.replace(/^["']|["']$/g, '');
            if (!ct) continue;
            if (!afterOpts && ct === '--') {
              afterOpts = true;
              continue;
            }
            if (!afterOpts && /^-[PLen]+$/.test(ct)) {
              continue;
            }
            dest = ct;
            break;
          }
          const nextBase = normalizeCandidatePath(dest ?? '~', cmdBase, homeDir);
          if (nextBase) {
            if (unwrapped.headBase === 'pushd') dirStack.push(cmdBase);
            cmdBase = nextBase;
            if (pathTouchesOrContainsHome(cmdBase, gvHomes, false)) {
              return { reachesProduct: true, reason: `Command changes directory into GoodVibes state home (${dest ?? '~'}).` };
            }
          }
          continue;
        }
        if (unwrapped.headBase === 'popd') {
          const popped = dirStack.pop();
          if (popped) cmdBase = popped;
          continue;
        }
        if (CONTAINER_RUNTIMES.has(unwrapped.headBase)) {
          const mountHit = checkContainerBindMounts(
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            cmdBase,
            homeDir,
            gvHomes,
          );
          if (mountHit) return mountHit;
        }
        if (TERMINAL_DRIVERS.has(unwrapped.headBase)) {
          return { reachesProduct: true, reason: `Terminal multiplexer/driver "${unwrapped.headBase}" can run commands outside the gate.` };
        }
        if (SCHEDULER_COMMANDS.has(unwrapped.headBase)) {
          return { reachesProduct: true, reason: `Scheduler/automation command "${unwrapped.headBase}" can run commands outside the gate.` };
        }
        if (REMOTE_SHELLS.has(unwrapped.headBase)) {
          const remoteHit = checkRemoteShellArgs(
            unwrapped.headBase,
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            localHostNames,
          );
          if (remoteHit) return remoteHit;
        }
        if (unwrapped.headBase === 'rsync') {
          const rsyncHit = checkRsyncArgs(unwrapped.restAfterHead.split(/\s+/).filter(Boolean), localHostNames);
          if (rsyncHit) return rsyncHit;
        }
        if (TAR_COMMANDS.has(unwrapped.headBase)) {
          const tarHit = checkTarArgs(unwrapped.restAfterHead.split(/\s+/).filter(Boolean), localHostNames);
          if (tarHit) return tarHit;
        }
        if (unwrapped.headBase === 'bunx') {
          const bunxHit = checkBunXArgs(
            'bunx',
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            cmdBase,
            homeDir,
            gvHomes,
          );
          if (bunxHit) return bunxHit;
        }
        if (unwrapped.headBase === 'npx') {
          const npxHit = checkNpxArgs(
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            cmdBase,
            homeDir,
            gvHomes,
          );
          if (npxHit) return npxHit;
        }
        const buildRunFallbackHit = checkUnsandboxedBuildRun(
          unwrapped.headBase,
          unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
          unsandboxed,
        );
        if (buildRunFallbackHit) return buildRunFallbackHit;
        if (isInlineInterpreterName(unwrapped.headBase)) {
          const inlineHit = checkInlineInterpreterArgs(
            unwrapped.headBase,
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            cmdBase,
            homeDir,
            gvHomes,
            undefined,
            unsandboxed,
          );
          if (inlineHit) return inlineHit;
        }
        if (unwrapped.headBase === 'git') {
          const gitHit = checkGitExecArgs(
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean).map((t) => t.replace(/^["']|["']$/g, '')),
          );
          if (gitHit) return gitHit;
        }

        const normalizedSeg = seg.replace(/([^\s<>])(\d*(?:<<|>>|<>|<|>|&>|>&))([^\s<>])/g, '$1 $2 $3');
        const rawTokens = normalizedSeg.split(/\s+/).filter(Boolean);
        const headIdx = rawTokens.findIndex((t) => basename(t.replace(/^["']|["']$/g, '')).toLowerCase() === unwrapped.headBase);
        const argsAfterHead = headIdx >= 0 ? rawTokens.slice(headIdx + 1) : rawTokens.slice(1);
        const isRecursiveFlagGated =
          FLAG_GATED_RECURSIVE_CMDS.has(unwrapped.headBase) && hasRecursiveFlag(argsAfterHead);
        const isRecursiveSeg = RECURSIVE_SEARCH_CMD_NAMES.has(unwrapped.headBase) || isRecursiveFlagGated;
        const recCmd = isRecursiveSeg ? unwrapped.headBase : '';

        for (let i = 0; i < rawTokens.length; i += 1) {
          const rawTok = rawTokens[i]!;
          const tok = rawTok.replace(/^["']|["']$/g, '');
          if (!tok) continue;
          const redirStripped = tok.replace(/^(?:\d*(?:<<|>>|<>|<|>)|&>|>&)+/, '').replace(/^["']|["']$/g, '');
          const wasRedir = redirStripped !== tok;
          if (i === 0 && !wasRedir) continue;

          const candidatesToCheck = wasRedir
            ? (redirStripped ? [redirStripped] : [])
            : extractArgPathCandidates(rawTok);
          for (const clean of candidatesToCheck) {
            if (!clean) continue;
            if (shellPathCandidateReachesHomes(clean, cmdBase, gvHomes, homeDir, isRecursiveSeg)) {
              return { reachesProduct: true, reason: `Command argument "${clean}" reaches GoodVibes state directory.` };
            }
          }
        }

        if (isRecursiveSeg) {
          const recIdx = rawTokens.findIndex((t) => basename(t.replace(/^["']|["']$/g, '')).toLowerCase() === recCmd);
          const argsAfterCmd = recIdx >= 0 ? rawTokens.slice(recIdx + 1) : rawTokens.slice(1);
          const recHit = checkRecursiveImplicitCwd(recCmd, argsAfterCmd, cmdBase, homeDir, gvHomes);
          if (recHit) return recHit;
        }
      }
    }
  }

  return { reachesProduct: false };
}
