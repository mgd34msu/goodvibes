/**
 * Remembered command-prefix safety checks, shell command candidate expansion,
 * sensitive-path matching, read-only command verification, and `sed` shell-exec inspection.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { assertWithinWorkspace, BROWSER_FOLDERS, foldCase, inPlainLetters, isWindowsStylePath, knownBrowserFolders } from '@goodvibes/sandbox';
import { extractTokenPathCandidates } from './short-flag-paths.ts';
import { extractRawInputPaths, normalizeCandidatePath } from './product-reach.ts';
import {
  buildShellAssignedVarMap,
  createSameCommandWriteState,
  expandShellAssignedVars,
  lineHasOrderedMatch,
  matchesLongOpt,
  matchLongOpt,
  recordProgramWriteRedirects,
  recordProgramWritesForScriptCheck,
  wasPathWrittenInCommand,
} from './product-reach-paths.ts';
import { analyzeSedScript, classifyBsdInPlaceSecondPositional } from './product-reach-interpreters.ts';
import {
  expandShellBraces,
  REDIRECT_FD_PREFIX_RE,
  shellGlobMatches,
  stripRedirectFdPrefix,
  walkShellCommand,
  type WalkedProgram,
} from './shell-ast/index.ts';
import {
  canDynamicWordBeFlag,
  GIT_READONLY_SAFE_BOOL_LONG_FLAGS,
  GIT_READONLY_SAFE_BOOL_SHORT_CHARS,
} from './shell-ast/option-flag-specs.ts';
import { isOnlyWildcards } from './shell-ast/braces-and-globs.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { resolvePathFollowSymlinks, resolvePathThroughSymlinks } from './shell-ast/walk-paths.ts';
import { WRAPPER_SPECS } from './shell-ast/wrapper-specs.ts';
import { collectCombinedShellAssignments } from './destructive-ops.ts';


const UNSAFE_REMEMBER_PREFIX_HEADS: ReadonlySet<string> = new Set([
  ...Object.keys(WRAPPER_SPECS),
  '!', 'coproc', 'if', 'while', 'until', 'for', 'select', 'case', 'function',
  'sh', 'bash', 'bash5', 'zsh', 'zsh5', 'dash', 'ksh', 'ksh93', 'pdksh', 'oksh', 'ash', 'mksh', 'yash',
  'fish', 'csh', 'tcsh', 'nu', 'nushell', 'elvish', 'xonsh', 'ion', 'eval', 'exec', 'source', '.',
  'parallel', 'find', 'fd', 'fdfind', 'rg', 'ripgrep', 'busybox',
  'tmux', 'screen', 'byobu', 'zellij',
  'rm', 'unlink', 'shred', 'srm', 'wipe', 'wipefs', 'dd', 'mkfs', 'truncate', 'chmod', 'chown',
  'tee', 'cp', 'mv', 'ln', 'install', 'patch',
  'python', 'python2', 'python3', 'pypy', 'pypy3', 'node', 'nodejs', 'bun', 'bunx', 'deno', 'npx', 'tsx', 'ts-node', 'perl', 'ruby', 'php', 'lua', 'luajit',
  'osascript', 'pwsh', 'powershell', 'swift', 'julia', 'rscript', 'elixir', 'erl', 'tclsh', 'wish', 'groovy', 'guile', 'racket',
  'uv', 'pip', 'pip3', 'pipx', 'poetry', 'pdm', 'hatch', 'bundle', 'gem', 'composer', 'dotnet', 'mix', 'bazel', 'nix',
  'gh', 'glab', 'aws', 'gcloud', 'az', 'systemctl', 'launchctl',
  'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk', 'sed', 'gsed', 'tar', 'gtar', 'bsdtar', 'unzip', 'zip', 'cpio', '7z', '7za', '7zz', 'jar', 'crontab',
  'vim', 'nvim', 'vi', 'view', 'vimdiff', 'gvim', 'ex', 'rview', 'rvim', 'ed', 'red',
  'cmake', 'man', 'split', 'gsplit', 'sort',
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'valkey-cli', 'duckdb', 'cqlsh',
  'docker-compose', 'podman-compose',
  'curl', 'wget', 'ssh', 'slogin', 'autossh', 'mosh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'telnet',
  'make', 'just', 'task', 'terraform', 'ansible', 'ansible-playbook', 'helm', 'ctr', 'crictl', 'gradle', 'gradlew', 'mvn', 'mvnw',
]);

const UNSAFE_REMEMBER_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'push', 'reset', 'clean', 'restore', 'checkout', 'switch', 'branch', 'rebase', 'filter-branch',
  'config', 'remote', 'tag', 'merge', 'cherry-pick', 'am', 'apply', 'submodule', 'maintenance',
  'send-email', 'difftool', 'mergetool', 'bisect', 'clone', 'worktree', 'instaweb', 'web--browse',
]);

const UNSAFE_REMEMBER_CONTAINER_HEADS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'finch']);
const UNSAFE_REMEMBER_CONTAINER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run', 'exec', 'create', 'cp', 'save', 'export', 'compose', 'build', 'buildx', 'builder',
  'bake', 'f', 'b', 'dap', 'play', 'kube', 'login', 'push', 'pull', 'load', 'import', 'commit',
  'start', 'restart', 'attach', 'rm', 'rmi', 'image', 'container', 'volume', 'system',
  'swarm', 'plugin', 'context', 'trust', 'secret', 'config', 'stack', 'service',
]);

const UNSAFE_REMEMBER_KUBE_HEADS: ReadonlySet<string> = new Set(['kubectl', 'oc']);
const UNSAFE_REMEMBER_KUBE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'exec', 'run', 'cp', 'apply', 'delete', 'patch', 'edit', 'port-forward', 'proxy', 'debug', 'auth',
  'create', 'replace', 'scale', 'set', 'drain', 'cordon', 'taint', 'plugin', 'kustomize', 'config',
]);

const UNSAFE_REMEMBER_PKG_RUNNER_HEADS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'cargo', 'go']);
const UNSAFE_REMEMBER_PKG_RUNNER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run', 'run-script', 'exec', 'x', 'dlx', 'publish', 'create', 'init', 'install', 'i', 'ci', 'add',
  'start', 'build', 'generate', 'login', 'adduser', 'token', 'config', 'link', 'pkg', 'pack',
  'update', 'upgrade', 'uninstall', 'remove',
]);

const LEADING_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/**
 * Returns false for overly broad shell interpreters, wrappers, launchers, mutating git prefixes,
 * container/orchestrator/task-runner exec prefixes, compound/metacharacter commands, flag-only 2-token prefixes,
 * or destructive removers (e.g. `bash -c`, `sh`, `rm -rf`, `sudo`, `env`, `nice -n`, `git -C`, `git push`,
 * `docker run`, `kubectl exec`, `npm run`, `make`) that must NEVER be remembered as allow prefixes.
 */
export function isSafeRememberedCommandPrefix(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (!trimmed) return false;
  // Reject shell metacharacters (compound commands, redirects, globs, subshells, escapes) AND quotes
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  if (/['"\\]/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  let cmdIdx = 0;
  while (cmdIdx < tokens.length && LEADING_ENV_ASSIGNMENT_RE.test(tokens[cmdIdx]!)) {
    cmdIdx += 1;
  }
  const cmdTokens = tokens.slice(cmdIdx);
  if (cmdTokens.length === 0) return false;
  const first = cmdTokens[0]!;
  if (first.startsWith('!')) return false;
  const base = first.slice(first.lastIndexOf('/') + 1).toLowerCase();
  if (
    !base
    || base.startsWith('!')
    || UNSAFE_REMEMBER_PREFIX_HEADS.has(base)
    || base.startsWith('mkfs.')
    || /^python\d+(?:\.\d+)?t?$/.test(base)
    || /^pypy\d*(?:\.\d+)?$/.test(base)
    || /^lua(?:jit)?\d*(?:\.\d+)?$/.test(base)
    || /^node(?:js)?\d+(?:\.\d+)?$/.test(base)
    || /^ruby\d+(?:\.\d+)?$/.test(base)
    || /^perl\d+(?:\.\d+)?$/.test(base)
    || /^php\d+(?:\.\d+)?$/.test(base)
  ) {
    return false;
  }
  const second = cmdTokens[1]?.toLowerCase();
  if (base === 'git') {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_GIT_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_CONTAINER_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_CONTAINER_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_KUBE_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_KUBE_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_PKG_RUNNER_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_PKG_RUNNER_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (cmdTokens.length === 2 && second && second.startsWith('-')) {
    return false;
  }
  return true;
}

/**
 * Linear-time O(N) extractor for `find ... -exec[dir] <cmd> ;` / `\;` / `{} +` bodies
 * (replaces quadratic backtracking `FIND_EXEC_RE` on repeated `-exec` without terminators).
 */
function extractFindExecBodiesLinear(cmd: string): string[] {
  if (!/\bfind\b/.test(cmd) || !cmd.includes('-exec')) return [];
  const results: string[] = [];
  const tokenRe = /\S+/g;
  let sawFind = false;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cmd)) !== null) {
    const tok = m[0]!;
    if (tok === ';' || tok === '&&' || tok === '||' || tok === '|') {
      sawFind = false;
      continue;
    }
    if (!sawFind) {
      const clean = tok.replace(/^["']|["']$/g, '');
      const base = basename(clean).toLowerCase();
      if (base === 'find') sawFind = true;
      continue;
    }
    if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
      const bodyTokens: string[] = [];
      let terminated = false;
      while ((m = tokenRe.exec(cmd)) !== null) {
        const t = m[0]!;
        if (t === ';' || t === '\\;') {
          terminated = true;
          break;
        }
        if (t === '+' && bodyTokens.length > 0 && bodyTokens[bodyTokens.length - 1] === '{}') {
          terminated = true;
          break;
        }
        if (t.endsWith(';') && t.length > 1 && !t.endsWith('\\;')) {
          bodyTokens.push(t.slice(0, -1));
          terminated = true;
          break;
        }
        if (t.endsWith('\\;') && t.length > 2) {
          bodyTokens.push(t.slice(0, -2));
          terminated = true;
          break;
        }
        bodyTokens.push(t);
      }
      if (terminated && bodyTokens.length > 0) {
        results.push(bodyTokens.join(' '));
      }
      if (!terminated) break;
    }
  }
  return results;
}

const SUBSHELL_RE = /\$\(([^()]+)\)|`([^`]+)`|\(([^()]+)\)|\{\s*([^{}]+?)\s*;?\s*\}/g;
const LOCAL_SCRIPT_INVOCATION_RE = /(?:^|[;&|\r\n]\s*)(?:(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|ksh|source|\.)(?:\s+-[a-zA-Z]+)*)\s+|\.\/)(["']?)([^\s;&|'"`<>()]+)\1/g;
export const OPAQUE_DYNAMIC_EXEC_RE =
  /\b(?:eval\s+["']?\$|(?:sh|bash|zsh|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+["']?\$)|\|\s*(?:\/[^\s;|&]*\/)?(?:sh|bash|zsh|dash|ksh|python\d*(?:\.\d+)?t?|pypy\d*(?:\.\d+)?|node(?:js)?\d*(?:\.\d+)?|bun|deno|ruby\d*(?:\.\d+)?|perl\d*(?:\.\d+)?|php\d*(?:\.\d+)?|lua(?:jit)?\d*(?:\.\d+)?)\b/;

const RAW_BLOCK_DEV_SUFFIX_SRC = '\\/dev\\/(?:sd[a-z]\\d*|nvme\\d+n\\d+(?:p\\d+)?|hd[a-z]\\d*|vd[a-z]\\d*|xvd[a-z]\\d*|mmcblk\\d+(?:p\\d+)?|r?disk\\d+(?:s\\d+)?|loop\\d+|md\\d+|dm-\\d+)';
const DD_HEAD_RE = /\bdd\b/;
const DD_OF_RAW_DEV_RE = new RegExp(`\\bof=${RAW_BLOCK_DEV_SUFFIX_SRC}`);
const TEE_HEAD_RE = /\btee\b/;
const TEE_RAW_DEV_RE = new RegExp(`\\s${RAW_BLOCK_DEV_SUFFIX_SRC}(?=$|[\\s;|&)])`);

export const BUILTIN_NEVER_RUN_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  { test: (s) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(s), label: 'a command that starts itself over and over until nothing else can run (fork bomb)' },
  { test: (s) => /\bmkfs(?:\.[a-z0-9]+)?\b/.test(s), label: 'formatting a disk (mkfs)' },
  {
    test: (s) => s.includes('/dev/') && lineHasOrderedMatch(s, DD_HEAD_RE, DD_OF_RAW_DEV_RE),
    label: 'overwriting a disk (dd)',
  },
  {
    test: (s) => s.includes('/dev/') && new RegExp(`(?:&>>?|>>?|>\\||<>)\\s*${RAW_BLOCK_DEV_SUFFIX_SRC}`).test(s),
    label: 'writing straight onto a disk',
  },
  {
    test: (s) => s.includes('/dev/') && lineHasOrderedMatch(s, TEE_HEAD_RE, TEE_RAW_DEV_RE),
    label: 'writing straight onto a disk (tee)',
  },
];

const SIMPLE_WRAPPER_WORDS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'exec', 'xargs']);

/** Linear-time O(N) wrapper prefix stripper (zero backtracking). */
function stripShellWrapperPrefixLinear(cmd: string): string {
  const tokens = cmd.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const base = tokens[i]!.toLowerCase();
    if (!SIMPLE_WRAPPER_WORDS.has(base)) break;
    i += 1;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (t === '--') { i += 1; break; }
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
      if (t.startsWith('-')) {
        const takesVal =
          (base === 'sudo' && /^-[ugCDhprtTU]$/.test(t))
          || (base === 'nice' && t === '-n')
          || (base === 'env' && (t === '-u' || t === '-C' || t === '-S'))
          || (base === 'xargs' && /^-[InLPadE]$/.test(t));
        i += takesVal && i + 1 < tokens.length ? 2 : 1;
        continue;
      }
      break;
    }
  }
  return tokens.slice(i).join(' ');
}
const SHELL_C_WRAPPER_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(['"])([\s\S]+?)\1/g;
const EVAL_QUOTED_WRAPPER_RE = /\beval\s+(['"])([\s\S]+?)\1/g;
const EVAL_UNQUOTED_WRAPPER_RE = /\beval\s+([^;&|\r\n]+)/g;

export function resolveCandidateWorkingDirs(
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
): { readonly dirs: readonly string[]; readonly hasExplicitWorkingDir: boolean } {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const primary = workspaceRoot ?? process.cwd();
  const dirs = new Set<string>([primary]);
  const rawExtracted = extractRawInputPaths(rawInput);
  let hasExplicitWorkingDir = false;
  for (const wd of rawExtracted.workingDirs) {
    const norm = normalizeCandidatePath(wd, primary, homeDir);
    if (norm) {
      dirs.add(norm);
      hasExplicitWorkingDir = true;
    }
  }
  return { dirs: [...dirs], hasExplicitWorkingDir };
}

/** Extract inner commands from POSIX Shell AST walk, shell wrappers, subshells, command substitutions, find -exec, and local scripts on disk. */
export function expandShellCommandCandidates(
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  const candidates = new Set<string>();
  const inspectedScripts = new Set<string>();
  const queue: string[] = [command.trim()];
  const { dirs: candidateCwds, hasExplicitWorkingDir } = resolveCandidateWorkingDirs(workspaceRoot, rawInput);
  const readScripts = Boolean(workspaceRoot) || hasExplicitWorkingDir;

  // 1. Run POSIX Shell AST walker across every candidate working directory (`workspaceRoot` + `rawInput` workingDirs)
  //    so quoted/escaped executables (`g''it`, `$'rm'`, `r\m`), all wrappers (`timeout`, `env -S`, `flock -c`,
  //    `script -c`, `parallel :::`, `busybox`, `sudo`, `xargs`, `find -exec`, `sh -c`, `eval`, `source`),
  //    and bounded local scripts are accurately unwrapped before pattern & product-reach checks.
  for (const cwd of candidateCwds) {
    const walked = walkShellCommand(
      command,
      {
        cwd,
        readScripts,
      },
      {
        onProgram: (prog) => {
          const joined = prog.commandText.trim();
          if (joined && !candidates.has(joined)) queue.push(joined);
        },
        onCode: (info) => {
          const trimmed = info.code.trim();
          if (trimmed && !candidates.has(trimmed)) queue.push(trimmed);
        },
      },
    );
    for (const reconstructed of walked.reconstructedCommands) {
      const joined = reconstructed.trim();
      if (joined && !candidates.has(joined)) queue.push(joined);
    }
  }

  while (queue.length > 0 && candidates.size < 512) {
    const cur = queue.shift()!.trim();
    if (!cur || candidates.has(cur)) continue;
    candidates.add(cur);

    // Strip backslash escapes (e.g. `r\m -rf /`) and quotes
    const unescaped = cur.replace(/\\([^\r\n])/g, '$1');
    if (unescaped && !candidates.has(unescaped)) queue.push(unescaped);
    const unquoted = unescaped.replace(/["']/g, '');
    if (unquoted && !candidates.has(unquoted)) queue.push(unquoted);

    const stripped = stripShellWrapperPrefixLinear(cur);
    if (stripped && stripped !== cur && !candidates.has(stripped)) {
      queue.push(stripped);
    }
    for (const m of cur.matchAll(SHELL_C_WRAPPER_RE)) {
      if (m[2] && !candidates.has(m[2])) queue.push(m[2]);
    }
    for (const m of cur.matchAll(EVAL_QUOTED_WRAPPER_RE)) {
      if (m[2] && !candidates.has(m[2])) queue.push(m[2]);
    }
    for (const m of cur.matchAll(EVAL_UNQUOTED_WRAPPER_RE)) {
      const inner = m[1]?.trim();
      if (inner && !inner.startsWith('"') && !inner.startsWith("'") && !candidates.has(inner)) {
        queue.push(inner);
      }
    }
    for (const m of cur.matchAll(SUBSHELL_RE)) {
      const inner = (m[1] ?? m[2] ?? m[3] ?? m[4])?.trim();
      if (inner && !candidates.has(inner)) queue.push(inner);
    }
    for (const inner of extractFindExecBodiesLinear(cur)) {
      if (inner && !candidates.has(inner)) queue.push(inner);
    }
    if (readScripts) {
      for (const m of cur.matchAll(LOCAL_SCRIPT_INVOCATION_RE)) {
        const scriptRel = m[2]?.trim();
        if (!scriptRel || scriptRel.startsWith('-')) continue;
        for (const baseDir of candidateCwds) {
          try {
            const safeAbs = assertWithinWorkspace(baseDir, scriptRel);
            if (inspectedScripts.has(safeAbs)) continue;
            inspectedScripts.add(safeAbs);
            if (existsSync(safeAbs) && statSync(safeAbs).isFile() && statSync(safeAbs).size <= 32 * 1024) {
              const scriptBody = readFileSync(safeAbs, 'utf8');
              // Add full script body directly as a candidate so large scripts with >50 harmless lines cannot truncate later lines
              const cleanedLines = scriptBody
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.length > 0 && !l.startsWith('#'));
              if (cleanedLines.length > 0) {
                const joined = cleanedLines.join('\n');
                if (!candidates.has(joined)) queue.push(joined);
              }
            }
          } catch {
            // Ignore unreadable or out-of-workspace script paths
          }
        }
      }
    }
  }
  return [...candidates];
}

const DESTRUCTIVE_RM_RE =
  /\brm\s+(?:(?:-[a-zA-Z]*[rR][a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*[rR])[a-zA-Z]*|(?:-(?:r|R)|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?)\s+(?:-f|--f(?:o(?:r(?:c(?:e)?)?)?)?)|(?:-f|--f(?:o(?:r(?:c(?:e)?)?)?)?)\s+(?:-(?:r|R)|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?))(?:\s+--)?\s+(?:\/|(?:~|\$HOME|\$\{HOME\}|\.\.)(?=$|[\s/;|&)]))/;
const GIT_PUSH_HEAD_RE = /\bgit\s+push\b/;
const GIT_FORCE_FLAG_RE = /(?:--for(?:c(?:e(?:-[a-z-]+)?)?)?|-f\b)/;
const CURL_WGET_HEAD_RE = /\b(?:curl|wget)\b/;
const PIPE_SHELL_TAIL_RE = /\|\s*(?:sh|bash|zsh)\b/;
export const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  {
    test: (s) => DESTRUCTIVE_RM_RE.test(s),
    label: 'recursive forced deletion outside workspace',
  },
  {
    test: (s) => lineHasOrderedMatch(s, GIT_PUSH_HEAD_RE, GIT_FORCE_FLAG_RE),
    label: 'force-pushing Git history',
  },
  {
    test: (s) => /\bgit\s+reset\s+--h(?:a(?:r(?:d)?)?)?\b/.test(s),
    label: 'hard-resetting Git working tree',
  },
  {
    test: (s) => s.includes('|') && lineHasOrderedMatch(s, CURL_WGET_HEAD_RE, PIPE_SHELL_TAIL_RE),
    label: 'piping remote script directly into shell',
  },
  {
    test: (s) => /\b(?:mkfs|dd\s+if=|shutdown|reboot|chmod\s+(?:-R|--rec(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)\s+777\s+\/)/.test(s),
    label: 'destructive system-level command',
  },
];

/** The folders of browsers that the sandbox closes to commands, as they are named in a command or a path. */
function browserFolders(): RegExp {
  const byFolder = new Map<string, string[]>();
  for (const path of BROWSER_FOLDERS) {
    const folder = path.slice(0, path.lastIndexOf('/') + 1);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), path.slice(folder.length)]);
  }
  const names = [...byFolder].map(([folder, inside]) => {
    const any = `${folder}(?:${inside.join('|')})`.replaceAll('.', '\\.');
    // A project can have a folder of this name too. Only in the home folder does it hold the data of programs.
    return folder === 'snap/' ? `(?:~|\\$HOME|\\$\\{HOME\\}|/root|/home/[^/\\s]+)/${any}|${any}/(?:common|current|x?\\d+)` : any;
  });
  return new RegExp(`(?:^|[\\s/"'=<>(\`;|&:])(?:${names.join('|')})(?:/|$|[\\s"';|&><)\`*?[\\]{}])`, 'i');
}

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\s/"'=<>(`;|&:])\.ssh(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.aws(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gnupg(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.env(?:\.[a-zA-Z0-9_.-]*)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.git\/(?:hooks\/|config(?=$|[\s"';|&><)`*?[\]{}]))/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gitconfig(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/git\/config(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.kube(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.docker(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/gh(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/gcloud(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.azure(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/op(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/hub(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/git\/credentials(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.password-store(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.local\/share\/keyrings(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.cargo\/credentials(?:\.toml)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gem\/credentials(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.yarnrc(?:\.yml)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.local\/share\/fish\/fish_history(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.(?:npmrc|netrc|pgpass|pypirc|git-credentials|bash_history|zsh_history|python_history|node_repl_history|psql_history|mysql_history)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])(?:Library\/(?:Keychains|Cookies|Messages|Mail)|Google\/Chrome|BraveSoftware|Mozilla\/Firefox)(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  browserFolders(),
  /(?:^|[\s/"'=<>(`;|&:])\/etc\/(?:shadow|master\.passwd)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])(?:goodvibes\.db|decisions\.db|daemon\.json|secrets\.enc|secrets\.key|backups)(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /\.(?:pem|key|p12|pfx|gvbackup)(?=$|[\s"';|&><)`*?[\]{}])/i,
];

const SAFE_READ_ONLY_CMD_RE = /^(?:git\s+(?:status|diff|log|show|rev-parse)(?=$|\s)|git\s+branch(?:\s+(?:--list|--show-current|-a|--all|-r|--remotes|-v|-vv))?$|(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|uname|echo)(?=$|\s))/;
// Block shell chaining, redirection, subshells, command substitution, escaping, NUL, AND globbing (*, ?, [, ], {, })
export const SHELL_METACHAR_RE = /[;&|><`$\\\r\n*?[\]{}()\0]/;
const UNSAFE_FIND_FLAG_TAIL_RE = /\s(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b)/;
const UNSAFE_RG_FLAG_TAIL_RE = /\s--pre(?:-glob)?(?:=|\s|$)/;
const UNSAFE_GIT_LONG_FLAG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--output', 5],
  ['--ext-diff', 6],
  ['--textconv', 6],
  ['--open-files-in-pager', 6],
  ['--sendmail-cmd', 6],
  ['--to-cmd', 5],
  ['--cc-cmd', 5],
  ['--header-cmd', 6],
  ['--extcmd', 5],
  ['--exec', 4],
  ['--exec-path', 7],
  ['--upload-pack', 4],
  ['--receive-pack', 5],
  ['--browser', 5],
  ['--tool', 5],
  ['--httpd', 5],
  ['--template', 5],
];
const UNSAFE_GO_FLAG_TAIL_RE = /\s(?:--?(?:exec|toolexec|overlay|modfile)(?:=|\s|$)|-C(?:\s|\S|$))/;
const UNSAFE_PKG_RUNNER_FLAG_TAIL_RE =
  /\s(?:--(?:userconfig|globalconfig|shell|script-shell|onload-script|prefix|dir|cwd|workspace|workspaces|filter|config|preload|require)(?:=|\s|$)|--config\.(?:script-shell|shell|userconfig|globalconfig|onload-script)(?:=|\s|$)|-[CwFr](?:\s|\S|$))/i;
const UNSAFE_CARGO_FLAG_TAIL_RE = /\s(?:--(?:config|manifest-path|target-dir)(?:=|\s|$)|-C(?:\s|\S|$))/;

function hasUnsafeGitFlagInLine(cmd: string): boolean {
  if (!/\bgit\b/.test(cmd)) return false;
  for (const line of cmd.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    const gitIdx = tokens.findIndex((t) => basename(t) === 'git');
    if (gitIdx < 0) continue;
    let prevFlagCouldTakeValue = false;
    for (let i = gitIdx + 1; i < tokens.length; i += 1) {
      const rawTok = tokens[i]!;
      const tok = rawTok.replace(/^["']|["']$/g, '');
      if (tok === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      const strippedEmpty = rawTok.replace(/^(?:''|"")+/, '');
      const rawHasUnquotedGlob = !(strippedEmpty.startsWith("'") && strippedEmpty.endsWith("'")) && !(strippedEmpty.startsWith('"') && strippedEmpty.endsWith('"')) && (/[*?[]/.test(strippedEmpty) || /[@+!*?]\(/.test(strippedEmpty));
      if (canDynamicWordBeFlag(tok, /[$`\\]/.test(rawTok), rawHasUnquotedGlob ? rawTok : false)) {
        return true;
      }
      if (!tok.startsWith('-') || tok === '-') continue;
      if (tok.startsWith('--')) {
        if (UNSAFE_GIT_LONG_FLAG_SPECS.some(([full, min]) => matchesLongOpt(tok, full, min))) {
          return true;
        }
        if (!tok.includes('=') && !GIT_READONLY_SAFE_BOOL_LONG_FLAGS.has(tok)) {
          prevFlagCouldTakeValue = true;
        }
        continue;
      }
      if (tok === '-c' || tok.startsWith('-c') || /^-[A-Za-z0-9]*O/.test(tok)) {
        return true;
      }
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j]!;
        if (!GIT_READONLY_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (j === tok.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
  }
  return false;
}

export function hasUnsafeReadOnlyFlags(cmd: string): boolean {
  return (
    lineHasOrderedMatch(cmd, /\bfind\b/, UNSAFE_FIND_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\brg\b/, UNSAFE_RG_FLAG_TAIL_RE)
    || hasUnsafeGitFlagInLine(cmd)
    || lineHasOrderedMatch(cmd, /\bgo\b/, UNSAFE_GO_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\b(?:npm|pnpm|yarn|bun)\b/, UNSAFE_PKG_RUNNER_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\bcargo\b/, UNSAFE_CARGO_FLAG_TAIL_RE)
  );
}

const SENSITIVE_GLOB_SINGLE_SEGMENTS: readonly string[] = [
  '.ssh', '.aws', '.gnupg', '.env', '.env.local', '.kube', '.docker', '.azure',
  '.npmrc', '.netrc', '.pgpass', '.pypirc', '.git-credentials', '.gitconfig', '.bash_history',
  '.zsh_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
  '.password-store', '.yarnrc', '.yarnrc.yml', 'goodvibes.db', 'decisions.db', 'daemon.json', 'secrets.enc', 'secrets.key', 'backups',
];
const SENSITIVE_GLOB_SEGMENT_PAIRS: readonly (readonly string[])[] = [
  ['.git', 'hooks'],
  ['.git', 'config'],
  ['.config', 'git', 'config'],
  ['.config', 'gh'],
  ['.config', 'gcloud'],
  ['.config', 'op'],
  ['.config', 'hub'],
  ['.config', 'git', 'credentials'],
  ['.local', 'share', 'keyrings'],
  ['.cargo', 'credentials'],
  ['.cargo', 'credentials.toml'],
  ['.gem', 'credentials'],
  ['etc', 'shadow'],
  ['etc', 'master.passwd'],
];

function posixGlobMatchesSensitiveSegment(patternSeg: string, targetSeg: string): boolean {
  if (targetSeg.startsWith('.') && !patternSeg.startsWith('.')) return false;
  return shellGlobMatches(patternSeg.toLowerCase(), targetSeg.toLowerCase());
}

function extglobSegmentToConservativeGlobs(seg: string): string[] {
  if (!/[@+!*?]\(/.test(seg)) return [seg];
  // `@(a|b)` is exactly one of its words, so `*.@(jpg|png)` names those two kinds of file and no key file.
  const one = /^((?:(?![@+!*?]\().)*)@\(([\w.*?|-]*)\)((?:(?![@+!*?]\().)*)$/.exec(seg);
  if (one) return one[2]!.split('|').map((word) => `${one[1]!}${word}${one[3]!}`);
  let collapsed = seg;
  for (let pass = 0; pass < 8 && /[@+!*?]\([^()]*\)/.test(collapsed); pass += 1) {
    collapsed = collapsed.replace(/[@+!*?]\([^()]*\)/g, '*');
  }
  if (/[@+!*?]\(/.test(collapsed)) {
    collapsed = collapsed.replace(/[@+!*?]\(.*/g, '*');
  }
  const out = [collapsed];
  if (/^[@+!*?]\(/.test(seg)) {
    out.push(`.${collapsed}`);
  }
  return out;
}

const SENSITIVE_KEY_EXTENSIONS: readonly string[] = ['pem', 'key', 'p12', 'pfx', 'gvbackup'];

function segmentMatchesSensitiveGlob(seg: string): boolean {
  if (isOnlyWildcards(seg)) return false;
  for (const globSeg of extglobSegmentToConservativeGlobs(seg)) {
    if (SENSITIVE_GLOB_SINGLE_SEGMENTS.some((target) => posixGlobMatchesSensitiveSegment(globSeg, target))) {
      return true;
    }
    const dotIdx = globSeg.lastIndexOf('.');
    if (dotIdx >= 0) {
      const extPat = globSeg.slice(dotIdx + 1).toLowerCase();
      if (extPat && SENSITIVE_KEY_EXTENSIONS.some((ext) => shellGlobMatches(extPat, ext))) {
        return true;
      }
    }
  }
  return false;
}

/** Whether this names the folder of a browser that was found where nobody expects one, or something in it. */
function namesFoundBrowser(text: string): boolean {
  const folders = knownBrowserFolders();
  if (folders.size === 0) return false;
  const home = process.env['HOME']?.trim() || homedir();
  const lowerText = foldCase(text);
  return [...folders].some((folder) => {
    const inHome = folder.startsWith(`${home}/`) ? ['~', '$HOME', '${HOME}'].map((name) => `${name}${folder.slice(home.length)}`) : [];
    return [folder, ...inHome].some((name) => {
      const lowerName = foldCase(name);
      for (let at = lowerText.indexOf(lowerName); at >= 0; at = lowerText.indexOf(lowerName, at + 1)) {
        if (/^(?:$|[\s/"';|&><)`*?[\]{}])/.test(lowerText.slice(at + lowerName.length, at + lowerName.length + 1))) return true;
      }
      return false;
    });
  });
}

export function pathMatchesSensitivePattern(asWritten: string): boolean {
  const rawPath = inPlainLetters(asWritten);
  const slashPath = rawPath.replace(/\\/g, '/');
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(rawPath) || re.test(slashPath)) || namesFoundBrowser(rawPath)) return true;
  const braceRes = rawPath.includes('{') && rawPath.includes('}') ? expandShellBraces(rawPath, 64) : { values: [rawPath], truncated: false };
  if (braceRes.truncated) {
    // Truncated brace expansion touching dotfiles, extensions, wildcards, or brace-led path segments: fail closed.
    if (
      rawPath.includes('.')
      || /[*?[]/.test(rawPath)
      || /(?:^|[\s/\\"'=<>(`;|&:])\{/.test(rawPath)
    ) {
      return true;
    }
  }
  for (const variant of braceRes.values) {
    const slashVariant = variant.replace(/\\/g, '/');
    if (variant !== rawPath && SENSITIVE_PATH_PATTERNS.some((re) => re.test(variant) || re.test(slashVariant))) return true;
    if (/[*?[]/.test(variant) || /[@+!*?]\(/.test(variant)) {
      const segs = slashVariant.split('/').filter((s) => s.length > 0 && s !== '.');
      for (const seg of segs) {
        if (segmentMatchesSensitiveGlob(seg)) {
          return true;
        }
      }
      for (const run of SENSITIVE_GLOB_SEGMENT_PAIRS) {
        for (let at = 0; at + run.length <= segs.length; at += 1) {
          if (
            !segs.slice(at, at + run.length).every(isOnlyWildcards)
            && run.every((word, offset) =>
              extglobSegmentToConservativeGlobs(segs[at + offset]!).some((g) => posixGlobMatchesSensitiveSegment(g, word)),
            )
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function expandTargetPathsWithRealpath(
  workspaceRoot: string,
  paths?: readonly string[],
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  const rawExtracted = extractRawInputPaths(rawInput);
  const allPaths = [...(paths ?? []), ...rawExtracted.paths];
  if (allPaths.length === 0) return [];
  const homeDir = process.env['HOME']?.trim() || homedir();
  const baseDirs = new Set<string>([workspaceRoot]);
  for (const wd of rawExtracted.workingDirs) {
    const normWd = normalizeCandidatePath(wd, workspaceRoot, homeDir);
    if (normWd) baseDirs.add(normWd);
  }
  const out = new Set<string>();
  for (const p of allPaths) {
    out.add(p);
    for (const baseDir of baseDirs) {
      try {
        const norm = normalizeCandidatePath(p, baseDir, homeDir);
        if (!norm) continue;
        out.add(norm);
        out.add(resolvePathThroughSymlinks(norm));
        const trimmedP = p.trim().replace(/^["']|["']$/g, '');
        if (trimmedP && !/^file:\/\//i.test(trimmedP) && !trimmedP.startsWith('~') && !trimmedP.startsWith('$HOME') && !trimmedP.startsWith('${HOME}')) {
          out.add(resolvePathFollowSymlinks(baseDir, trimmedP));
        }
      } catch {
        // Keep raw / lexical path
      }
    }
  }
  return [...out];
}

export function expandCommandPathsForSensitiveCheck(
  commands: readonly string[],
  workspaceRoot: string,
  rawInput?: Readonly<Record<string, unknown>>,
  knownFolders?: KnownFolders,
): string[] {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const rawExtracted = extractRawInputPaths(rawInput);
  const baseDirs = new Set<string>([workspaceRoot]);
  for (const wd of rawExtracted.workingDirs) {
    const normWd = normalizeCandidatePath(wd, workspaceRoot, homeDir);
    if (normWd) baseDirs.add(normWd);
  }
  const out = new Set<string>();
  const addPath = (raw: string, cwd: string, assignedMap: ReadonlyMap<string, readonly string[]>): void => {
    const varExp = expandShellAssignedVars(raw, assignedMap, homeDir, cwd);
    const expandedInputs = [...new Set([raw, ...varExp.values])];
    for (const candidateInput of expandedInputs) {
      if (!candidateInput) continue;
      const braceRes = expandShellBraces(candidateInput, 64);
      if (braceRes.truncated) {
        out.add(candidateInput);
      }
      for (const variant of braceRes.values) {
        const norm = normalizeCandidatePath(variant, cwd, homeDir);
        if (!norm) continue;
        out.add(norm);
        try {
          out.add(resolvePathThroughSymlinks(norm));
          const trimmedV = variant.trim().replace(/^["']|["']$/g, '');
          if (trimmedV && !/^file:\/\//i.test(trimmedV) && !trimmedV.startsWith('~') && !trimmedV.startsWith('$HOME') && !trimmedV.startsWith('${HOME}')) {
            out.add(resolvePathFollowSymlinks(cwd, trimmedV));
          }
        } catch {
          // keep lexical normalized path
        }
      }
    }
  };
  for (const cmd of commands) {
    for (const startBase of baseDirs) {
      const walked = walkShellCommand(cmd, { cwd: startBase, readScripts: true, knownFolders });
      const assignedMap = buildShellAssignedVarMap(
        collectCombinedShellAssignments(walked.assignments, walked.programs),
        process.env,
      );
      if (cmd.includes('{') && cmd.includes('}')) {
        for (const rawTok of cmd.trim().split(/\s+/)) {
          if (rawTok.includes('{') && rawTok.includes('}')) {
            addPath(rawTok, startBase, assignedMap);
          }
        }
      }
      for (const prog of walked.programs) {
        const cwd = prog.cwd || startBase;
        if (
          prog.rawProgram
          && (/[/\\~]/.test(prog.rawProgram) || prog.rawProgram.startsWith('.') || isWindowsStylePath(prog.rawProgram))
        ) {
          addPath(prog.rawProgram, cwd, assignedMap);
        }
        for (const arg of prog.args) {
          if (!arg) continue;
          const argCands = arg.includes('$')
            ? [...new Set([arg, ...expandShellAssignedVars(arg, assignedMap, homeDir, cwd).values])]
            : [arg];
          for (const cand of argCands) {
            if (!cand) continue;
            const tokenCandidates = extractTokenPathCandidates(cand);
            const candidates =
              cand.startsWith('-') && !cand.startsWith('--') && !cand.includes('=') && cand.length > 2 && tokenCandidates.length === 0
                ? [cand.slice(2)]
                : tokenCandidates;
            for (const extracted of candidates) {
              addPath(extracted, cwd, assignedMap);
            }
          }
        }
        for (const r of prog.redirects) {
          addPath(r.target.value, cwd, assignedMap);
        }
      }
    }
  }
  return [...out];
}

const OPAQUE_CWD_POLICY_IMPLICIT_PROGS: ReadonlySet<string> = new Set([
  'find', 'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind', 'tree', 'du',
  'ls', 'dir', 'vdir', 'cat', 'head', 'tail', 'cp', 'mv', 'rm', 'tar', 'gtar', 'bsdtar',
  'git', 'sed', 'gsed', 'sort', 'sponge', 'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk', 'stat', 'chmod', 'chown', 'chgrp',
  'ln', 'touch', 'tee', 'patch', 'unzip', 'zip', '7z', '7za', '7zz', 'scp', 'dd', 'install', 'unlink', 'shred',
  'truncate', 'mkdir', 'rmdir', 'rsync',
]);
const OPAQUE_CWD_POLICY_NON_PATH_PROGS: ReadonlySet<string> = new Set([
  'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'break', 'continue',
  'shift', 'sleep', 'cd', 'pushd', 'popd', 'dirs',
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'shopt',
  'alias', 'unalias', 'read', 'mapfile', 'readarray', 'let', 'trap', 'wait',
]);

export function findOpaqueCwdRelativeReason(programs: readonly WalkedProgram[]): string | undefined {
  for (const prog of programs) {
    if (prog.cwdOpaque !== true) continue;
    for (const r of prog.redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileRedir =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileRedir) {
        const target = r.target.value;
        if (target && (r.target.built || !isAbsolute(target))) {
          return `redirection "${target}" in an opaque working directory after dynamic or conditional cd`;
        }
      }
    }
    if (!isAbsolute(prog.rawProgram) && prog.rawProgram.includes('/')) {
      return `relative command "${prog.rawProgram}" in an opaque working directory after dynamic or conditional cd`;
    }
    if (OPAQUE_CWD_POLICY_IMPLICIT_PROGS.has(prog.program)) {
      return `command "${prog.program}" in an opaque working directory after dynamic or conditional cd`;
    }
    if (!OPAQUE_CWD_POLICY_NON_PATH_PROGS.has(prog.program)) {
      for (let i = 0; i < prog.args.length; i += 1) {
        const arg = prog.args[i]!;
        const built = prog.words[i + 1]?.built ?? false;
        if (!arg || arg.startsWith('-')) continue;
        if (built || (!isAbsolute(arg) && !/^https?:\/\//i.test(arg) && !/^\d+$/.test(arg))) {
          return `command "${prog.program}" with relative operand "${arg}" in an opaque working directory after dynamic or conditional cd`;
        }
      }
    }
  }
  return undefined;
}


export function readTextFileBounded(
  filePath: string,
  maxBytes: number,
): { readonly ok: true; readonly content: string } | { readonly ok: false } {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return { ok: false };
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > maxBytes) return { ok: false };
      return { ok: true, content: buf.subarray(0, n).toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { ok: false };
  }
}

/** Strip POSIX shell quotes and backslash escapes from a single owner never-run rule token (parity with `main:shellWord`). */
export function unquoteShellRuleWord(value: string): string {
  let out = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = value[i + 1];
      if (next === undefined) {
        out += ch;
        continue;
      }
      if (quote === '"' && !'$`"\\\n'.includes(next)) {
        out += ch;
        continue;
      }
      i += 1;
      if (next !== '\n') out += next;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? undefined : '"';
      continue;
    }
    if (ch === "'" && quote === undefined) {
      quote = "'";
      continue;
    }
    out += ch;
  }
  return out;
}


export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  const unquoted = trimmed.replace(/["']/g, '');
  const dotCollapsed = unquoted.replace(/\/+(?:\.\/+)+/g, '/').replace(/\/{2,}/g, '/');
  for (const candidate of [trimmed, unquoted, dotCollapsed]) {
    if (hasUnsafeReadOnlyFlags(candidate)) return false;
    if (pathMatchesSensitivePattern(candidate)) return false;
  }
  return SAFE_READ_ONLY_CMD_RE.test(trimmed);
}


const SED_EXEC_CHECK_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
  '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
  '--binary', '--help', '--version',
]);
const SED_EXEC_CHECK_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'n', 'E', 'r', 's', 'u', 'z', 'b', 'c', 'h', 'V',
]);

/**
 * Shared GNU/BSD `sed`/`gsed` shell-execution inspector used by BOTH `checkNeverRun` and
 * `matchRulesFromList` (`getDenyCommandViews`). Handles `-e`/`--expression`, `-f`/`--file`,
 * `-l`/`--line-length`, GNU/BSD `-i`/`--in-place`, and fails closed on unknown options,
 * dynamic expressions/paths, same-command script overwrites, and `e`/`s///e` payloads.
 */
export function inspectSedProgramsForShellExec(
  walkedByCwd: readonly { readonly cwd: string; readonly programs: readonly WalkedProgram[] }[],
  homeDir: string,
  workspaceRoot?: string,
): string | undefined {
  for (const { cwd: walkCwd, programs } of walkedByCwd) {
    const sedWriteState = createSameCommandWriteState();
    for (const prog of programs) {
      recordProgramWriteRedirects(prog, sedWriteState, homeDir);
      if (prog.program !== 'sed' && prog.program !== 'gsed') {
        recordProgramWritesForScriptCheck(prog, sedWriteState, homeDir);
        continue;
      }
      let sawScriptOpt = false;
      let sawBareShortInPlace = false;
      let afterDash = false;
      const scriptFragments: Array<
        | { readonly kind: 'inline'; readonly content: string }
        | { readonly kind: 'file'; readonly path: string; readonly built: boolean }
      > = [];
      const positionals: Array<{ readonly text: string; readonly built: boolean }> = [];
      for (let i = 0; i < prog.args.length; i += 1) {
        const a = prog.args[i]!;
        const built = Boolean(prog.words[i + 1]?.built);
        if (!afterDash && a === '--') {
          afterDash = true;
          continue;
        }
        if (afterDash || !a.startsWith('-') || a === '-') {
          if (!afterDash && built) {
            return `${prog.program} uses dynamic argument "${a}" before "--"`;
          }
          positionals.push({ text: a, built });
          continue;
        }
        if (built) {
          return `${prog.program} uses dynamic option "${a}"`;
        }
        if (a.startsWith('--')) {
          const exprOpt = matchLongOpt(a, '--expression', 3);
          const fileOpt = matchLongOpt(a, '--file', 4);
          const lineLenOpt = matchLongOpt(a, '--line-length', 4);
          if (exprOpt) {
            sawScriptOpt = true;
            if (exprOpt.hasEq) {
              scriptFragments.push({ kind: 'inline', content: exprOpt.eqValue ?? '' });
            } else if (prog.args[i + 1] !== undefined) {
              if (prog.words[i + 2]?.built) return `${prog.program} executes dynamic expression`;
              scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
            } else {
              return `${prog.program} --expression missing script`;
            }
          } else if (fileOpt) {
            sawScriptOpt = true;
            if (fileOpt.hasEq) {
              scriptFragments.push({ kind: 'file', path: fileOpt.eqValue ?? '', built });
            } else if (prog.args[i + 1] !== undefined) {
              const nextIdx = ++i;
              scriptFragments.push({ kind: 'file', path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
            } else {
              return `${prog.program} --file missing script path`;
            }
          } else if (lineLenOpt) {
            if (!lineLenOpt.hasEq && prog.args[i + 1] !== undefined) {
              i += 1;
            }
          } else if (matchesLongOpt(a, '--in-place', 4)) {
            // Optional `=SUFFIX`, consumes no separate token.
          } else if (!a.includes('=') && SED_EXEC_CHECK_BOOL_LONG_FLAGS.has(a)) {
            // Known safe boolean long flag.
          } else {
            return `${prog.program} uses unrecognized or abbreviated long option "${a}"`;
          }
        } else if (a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            if (ch === 'e') {
              sawScriptOpt = true;
              const attached = a.slice(j + 1);
              if (attached.length > 0) {
                scriptFragments.push({ kind: 'inline', content: attached });
              } else if (prog.args[i + 1] !== undefined) {
                if (prog.words[i + 2]?.built) return `${prog.program} executes dynamic expression`;
                scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
              } else {
                return `${prog.program} -e missing script`;
              }
              break;
            }
            if (ch === 'f') {
              sawScriptOpt = true;
              const attached = a.slice(j + 1);
              if (attached.length > 0) {
                scriptFragments.push({ kind: 'file', path: attached, built });
              } else if (prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                scriptFragments.push({ kind: 'file', path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else {
                return `${prog.program} -f missing script path`;
              }
              break;
            }
            if (ch === 'l') {
              if (j === a.length - 1 && prog.args[i + 1] !== undefined) {
                i += 1;
              }
              break;
            }
            if (ch === 'i') {
              if (j === a.length - 1) {
                // Standalone `-i` (or cluster ending in `i`): BSD `sed` consumes the next token as backup suffix.
                sawBareShortInPlace = true;
              }
              break;
            }
            if (!SED_EXEC_CHECK_BOOL_SHORT_CHARS.has(ch)) {
              return `${prog.program} uses unrecognized short option "-${ch}"`;
            }
          }
        }
      }
      const checkScriptText = (scriptText: string, onlyFlagExec = false): string | undefined => {
        const sedAnalysis = analyzeSedScript(scriptText);
        if (sedAnalysis.hasExec) {
          return `GNU ${prog.program} executes arbitrary shell commands via e / s///e`;
        }
        if (!onlyFlagExec && sedAnalysis.unterminated) {
          return `${prog.program} script has unterminated delimiters or trailing continuation backslash`;
        }
        return undefined;
      };
      if (!sawScriptOpt && positionals.length > 0) {
        if (positionals[0]!.built) {
          return `${prog.program} executes dynamic expression`;
        }
        const hit0 = checkScriptText(positionals[0]!.text);
        if (hit0) return hit0;
        if (sawBareShortInPlace) {
          const bsdMode = classifyBsdInPlaceSecondPositional(positionals.map((p) => p.text));
          if (bsdMode !== 'filename') {
            if (positionals[1]!.built) {
              return `${prog.program} executes dynamic expression`;
            }
            // Inspect positional[1] independently when `positionals[0]` looks like a BSD `-i <suffix>` backup extension.
            const hit1 = checkScriptText(positionals[1]!.text, bsdMode === 'candidate-script');
            if (hit1) return hit1;
          }
        }
      }
      const resolvedScripts: string[] = [];
      for (const frag of scriptFragments) {
        if (frag.kind === 'inline') {
          resolvedScripts.push(frag.content);
          continue;
        }
        if (frag.built || prog.cwdOpaque || !frag.path || frag.path === '-') {
          return `${prog.program} script file "${frag.path || '-'}" cannot be statically verified`;
        }
        const resolvedScript = normalizeCandidatePath(frag.path, prog.cwd || walkCwd || workspaceRoot || process.cwd(), homeDir);
        if (resolvedScript && wasPathWrittenInCommand(resolvedScript, sedWriteState)) {
          return `${prog.program} script file "${frag.path}" was modified in the same command`;
        }
        const readRes = resolvedScript ? readTextFileBounded(resolvedScript, 256 * 1024) : { ok: false as const };
        if (!readRes.ok) {
          return `${prog.program} script file "${frag.path}" cannot be read`;
        }
        resolvedScripts.push(readRes.content);
      }
      if (resolvedScripts.length > 0) {
        const hit = checkScriptText(resolvedScripts.join('\n'));
        if (hit) return hit;
      }
      recordProgramWritesForScriptCheck(prog, sedWriteState, homeDir);
    }
  }
  return undefined;
}
