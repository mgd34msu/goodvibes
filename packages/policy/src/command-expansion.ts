/**
 * Remembered command-prefix safety checks, shell command candidate expansion,
 * sensitive-path matching, read-only command verification, and `sed` shell-exec inspection.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { assertWithinWorkspace, inPlainLetters, isWindowsStylePath } from '@goodvibes/sandbox';
import {
  cantTell,
  fileChangedBefore,
  fileUnchecked,
  folderUnknown,
  hasNothing,
  onlyWhenRun,
  runsFromElsewhere,
  scriptOnlyWhenRun,
  scriptStopsEarly,
  scriptUsesMore,
  worksInUnknownFolder,
} from './command-reasons.ts';
import { extractTokenPathCandidates } from './short-flag-paths.ts';
import { extractRawInputPaths, normalizeCandidatePath } from './product-reach.ts';
import {
  buildShellAssignedVarMap,
  commandHasOrderedMatch,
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
import { braceValues, hasBraces, namesFor } from './shell-ast/brace-values.ts';
import { isOnlyWildcards } from './shell-ast/braces-and-globs.ts';
import { parseCommandASTBounded } from './shell-ast/parser.ts';
import { lookAtDisk } from './shell-ast/disk-lookups.ts';
import { isInHaste, noteLookPast, remembered } from './shell-ast/judgment-cache.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { inPlainForm, resolvePathFollowSymlinks, realPathOf } from './shell-ast/walk-paths.ts';
import { takenNames } from './shell-ast/output-destination.ts';
import { WRAPPER_SPECS } from './shell-ast/wrapper-specs.ts';
import { collectCombinedShellAssignments } from './destructive-ops.ts';
import { isHiddenMeant, leftOutBy, meantByPattern } from './whole-folders.ts';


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
  const findRe = /find/gi;
  let sawFind = false;
  let m: RegExpExecArray | null;
  for (;;) {
    if (!sawFind) {
      // Up to the next word with that in it nothing matters.
      findRe.lastIndex = tokenRe.lastIndex;
      let at = findRe.exec(cmd)?.index;
      if (at === undefined) break;
      while (at > tokenRe.lastIndex && /\S/.test(cmd.charAt(at - 1))) at -= 1;
      tokenRe.lastIndex = at;
    }
    m = tokenRe.exec(cmd);
    if (m === null) break;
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

const SUBSHELL_RE = /\$\(([^()]+)\)|`([^`]+)`|\(([^()]+)\)|\{([^{}]+)\}/g;
const LOCAL_SCRIPT_INVOCATION_RE = /(?:^|[;&|\r\n][^\S\r\n]*)(?:(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|ksh|source|\.)(?:\s+-[a-zA-Z]+)*)\s+|\.\/)(["']?)([^\s;&|'"`<>()]+)\1/g;
export const OPAQUE_DYNAMIC_EXEC_RE =
  /\b(?:eval\s+["']?\$|(?:sh|bash|zsh|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+["']?\$)|\|\s*(?:\/[^\s;|&]*\/)?(?:sh|bash|zsh|dash|ksh|python\d*(?:\.\d+)?t?|pypy\d*(?:\.\d+)?|node(?:js)?\d*(?:\.\d+)?|bun|deno|ruby\d*(?:\.\d+)?|perl\d*(?:\.\d+)?|php\d*(?:\.\d+)?|lua(?:jit)?\d*(?:\.\d+)?)\b/;

const RAW_BLOCK_DEV_SUFFIX_SRC = '\\/dev\\/(?:sd[a-z]\\d*|nvme\\d+n\\d+(?:p\\d+)?|hd[a-z]\\d*|vd[a-z]\\d*|xvd[a-z]\\d*|mmcblk\\d+(?:p\\d+)?|r?disk\\d+(?:s\\d+)?|loop\\d+|md\\d+|dm-\\d+)';
const DD_HEAD_RE = /\bdd\b/;
const DD_OF_RAW_DEV_RE = new RegExp(`\\bof=${RAW_BLOCK_DEV_SUFFIX_SRC}`);
const TEE_HEAD_RE = /\btee\b/;
const TEE_RAW_DEV_RE = new RegExp(`\\s${RAW_BLOCK_DEV_SUFFIX_SRC}(?=$|[\\s;|&)])`);

/** A file such as `mkfs.c` and a folder such as `mkfs-tools` have only the name in them. */
const MKFS_RE = /\bmkfs(?![-/]|\.(?:\d|ac|adoc|am|bash|c|cc|cfg|conf|cpp|css|cxx|d|diff|go|h|hh|hpp|html|in|ini|java|[cm]?js|json|jsx|kt|log|lua|md|mk|o|out|patch|php|pl|py|rb|rs|rst|s|sh|swift|toml|[cm]?ts|tsx|txt|xml|ya?ml|zig)\b)(?:\.[a-z0-9]+)?\b/;

export const BUILTIN_NEVER_RUN_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  { test: (s) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(s), label: 'a command that starts itself over and over until nothing else can run (fork bomb)' },
  { test: (s) => MKFS_RE.test(s), label: 'formatting a disk (mkfs)' },
  {
    test: (s) => s.includes('/dev/') && commandHasOrderedMatch(s, DD_HEAD_RE, DD_OF_RAW_DEV_RE),
    label: 'overwriting a disk (dd)',
  },
  {
    test: (s) => s.includes('/dev/') && new RegExp(`(?:&>>?|>>?|>\\||<>)\\s*${RAW_BLOCK_DEV_SUFFIX_SRC}`).test(s),
    label: 'writing straight onto a disk',
  },
  {
    test: (s) => s.includes('/dev/') && commandHasOrderedMatch(s, TEE_HEAD_RE, TEE_RAW_DEV_RE),
    label: 'writing straight onto a disk (tee)',
  },
];

const SIMPLE_WRAPPER_WORDS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'exec', 'xargs']);

/**
 * Linear-time O(N) wrapper prefix stripper (zero backtracking), with one blank where there are several. What stands in the next line is
 * another command, unless the line goes on there.
 */
function stripShellWrapperPrefixLinear(cmd: string): string {
  const [line = '', ...others] = cmd.trim().replace(/\\\r?\n/g, '').split(/\r?\n/).map((each) => each.trim().replace(/\s+/g, ' '));
  const tokens = line.split(' ');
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
  return [tokens.slice(i).join(' '), ...others].join('\n').trim();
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

/** Of which scripts in a command something else takes the output. Of all, when their own words can mean something else there. */
function takenIn(command: string): (script: string) => boolean {
  const parsed = parseCommandASTBounded(command);
  if (!parsed.ok || !parsed.ast || /\bexport\s+-\w*f|\b(?:declare|typeset)\s+-|\b(?:BASH_ENV|ENV|PATH)=/.test(command)) return () => true;
  return takenNames(parsed.ast, command);
}

/** Extract inner commands from POSIX Shell AST walk, shell wrappers, subshells, command substitutions, find -exec, and local scripts on disk. */
export function expandShellCommandCandidates(
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
  scriptsInPlainForm = false,
  leavesCodeOut = false,
): string[] {
  const { dirs, hasExplicitWorkingDir } = resolveCandidateWorkingDirs(workspaceRoot, rawInput);
  const readScripts = Boolean(workspaceRoot) || hasExplicitWorkingDir;
  return [...remembered(`candidates ${JSON.stringify([dirs, readScripts, scriptsInPlainForm, leavesCodeOut, isInHaste()])}`, command, () =>
    candidatesIn(command, dirs, readScripts, scriptsInPlainForm, leavesCodeOut))];
}

/** A script by the folder and its path there: where that leads, and what stands in it when it is a short one. Nothing where that is outside of the folder. */
const scriptInFolder = lookAtDisk('script in folder', (at): { readonly path: string; readonly text: string | undefined } | null => {
  const [folder = '', name = ''] = at.split('\0');
  try {
    const path = assertWithinWorkspace(folder, name);
    const found = statSync(path, { throwIfNoEntry: false });
    return { path, text: found?.isFile() && found.size <= 32 * 1024 ? readFileSync(path, 'utf8') : undefined };
  } catch {
    return null;
  }
});

function candidatesIn(command: string, candidateCwds: readonly string[], readScripts: boolean, scriptsInPlainForm: boolean, leavesCodeOut: boolean): readonly string[] {
  const candidates = new Set<string>();
  const inspectedScripts = new Set<string>();
  const queue: string[] = [command.trim()];
  let isTaken: ((name: string) => boolean) | undefined;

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
        scriptsInPlainForm,
      },
      {
        onProgram: (prog) => {
          const joined = prog.commandText.trim();
          if (joined && !candidates.has(joined)) queue.push(joined);
          // Without its quotes, what stands in a word looks like the end of the command.
          if (/[;&|]/.test(joined)) queue.push(prog.words.map(({ value }) => (/[;&|]/.test(value) ? value.replace(/[;&|\s]/g, '_') : value)).join(' '));
        },
        onCode: (info) => {
          const trimmed = info.code.trim();
          if (trimmed && !leavesCodeOut && !candidates.has(trimmed)) queue.push(trimmed);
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
      const inner = (m[1] ?? m[2] ?? m[3] ?? m[4]?.trim().replace(/(?<=.);$/s, ''))?.trim();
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
          const script = scriptInFolder(`${baseDir}\0${scriptRel}`);
          if (!script || inspectedScripts.has(script.path)) continue;
          inspectedScripts.add(script.path);
          try {
            const { text: asWritten } = script;
            if (asWritten !== undefined) {
              const isRead = /(?:^|[\s;&|])(?:source|\.)\s/.test(m[0]);
              const scriptBody = scriptsInPlainForm && !isRead && !(isTaken ??= takenIn(command))(scriptRel) ? inPlainForm(asWritten, baseDir) : asWritten;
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
/** `--force…`, `-f` also behind other letters (`-uf`; what follows an `o` is the value of `-o`), and a `+` in front of a branch. */
const GIT_FORCE_FLAG_RE = /(?:^|[\s"'])(?:--for(?:c(?:e(?:-[a-z-]+)?)?)?(?![a-z])|-[vqndu46]*f|\+[^\s"'+])/;
const CURL_WGET_HEAD_RE = /\b(?:curl|wget)\b/;
const PIPE_SHELL_TAIL_RE = /\|\s*(?:sh|bash|zsh)\b/;
export const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  {
    test: (s) => DESTRUCTIVE_RM_RE.test(s),
    label: 'recursive forced deletion outside workspace',
  },
  {
    test: (s) => commandHasOrderedMatch(s, GIT_PUSH_HEAD_RE, GIT_FORCE_FLAG_RE),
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

/** Folders, and files by their whole name, as patterns. One expression looks for all of them, so that a long text is gone through once. */
const SENSITIVE_FOLDERS: readonly string[] = [
  '\\.ssh', '\\.aws', '\\.gnupg', '\\.kube', '\\.docker', '\\.azure', '\\.password-store',
  '\\.config/(?:gh|gcloud|op)', '\\.local/share/keyrings',
  'Library/(?:Keychains|Cookies|Messages|Mail|Safari)', 'Library/Application Support/(?:Chromium|Firefox)', 'Google/Chrome', 'BraveSoftware', 'Mozilla/Firefox',
  '\\.(?:config|cache)/(?:google-chrome|chromium|microsoft-edge)', '\\.(?:cache/)?mozilla',
  'goodvibes\\.db', 'decisions\\.db', 'daemon\\.json', 'secrets\\.enc', 'secrets\\.key', 'backups',
];
const SENSITIVE_FILES: readonly string[] = [
  '\\.env(?:\\.[a-z0-9_.-]*)?', '\\.git/config', '\\.gitconfig', '\\.config/git/(?:config|credentials)', '\\.config/hub',
  '\\.cargo/credentials(?:\\.toml)?', '\\.gem/credentials', '\\.yarnrc(?:\\.yml)?', '\\.local/share/fish/fish_history',
  '\\.(?:npmrc|netrc|pgpass|pypirc|git-credentials|bash_history|zsh_history|python_history|node_repl_history|psql_history|mysql_history)',
  '/etc/(?:shadow|master\\.passwd)',
];
const NAME_ENDS = '(?:$|[\\s"\';|&><)`*?[\\]{}])';
const SENSITIVE_PATH_RE = new RegExp(
  `(?:^|[\\s/"'=<>(\`;|&:])(?:(?:${SENSITIVE_FOLDERS.join('|')})(?:/|${NAME_ENDS})|(?:${SENSITIVE_FILES.join('|')})${NAME_ENDS})`
  + `|\\.(?:pem|key|p12|pfx|gvbackup)${NAME_ENDS}`,
  'i',
);
/** What is in there holds no passwords, but Git runs it by itself. */
const IN_GIT_HOOKS_RE = /(?:^|[\s/"'=<>(`;|&:])\.git[\\/]hooks[\\/]/i;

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
const SENSITIVE_WITHOUT_DOT = SENSITIVE_GLOB_SINGLE_SEGMENTS.filter((name) => !name.startsWith('.'));
const SENSITIVE_GLOB_SEGMENT_PAIRS: readonly (readonly string[])[] = [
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
    // A dot in front has to be written out.
    if ((globSeg.startsWith('.') ? SENSITIVE_GLOB_SINGLE_SEGMENTS : SENSITIVE_WITHOUT_DOT).some((target) => posixGlobMatchesSensitiveSegment(globSeg, target))) {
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

/** The first word of each of them, with all that begin with it. */
const SENSITIVE_GLOB_RUNS = [...new Set(SENSITIVE_GLOB_SEGMENT_PAIRS.map(([first = '']) => first))]
  .map((first) => [first, SENSITIVE_GLOB_SEGMENT_PAIRS.filter((run) => run[0] === first)] as const);

/** A whole command can come here, with as many segments as it has slashes. */
function segmentsMatchSensitiveGlob(segs: readonly string[]): boolean {
  if ([...new Set(segs)].some(segmentMatchesSensitiveGlob)) return true;
  const isNamed = (globs: readonly string[], word: string): boolean => globs.some((glob) => posixGlobMatchesSensitiveSegment(glob, word));
  return segs.some((seg, at) => {
    const globs = extglobSegmentToConservativeGlobs(seg);
    for (const [first, runs] of SENSITIVE_GLOB_RUNS) {
      if (!isNamed(globs, first)) continue;
      for (const run of runs) {
        const found = segs.slice(at, at + run.length);
        if (found.length === run.length && !found.every(isOnlyWildcards) && run.every((word, i) => isNamed(extglobSegmentToConservativeGlobs(found[i]!), word))) return true;
      }
    }
    return false;
  });
}

/** Whose numbers count in a very long range. */
const SENSITIVE_NAMES: readonly string[] = SENSITIVE_KEY_EXTENSIONS.map((kind) => `.${kind}`);

/** What the `{…}` in a path or a command come to. Of many, those of each word for themselves. */
function withBracesWrittenOut(text: string): readonly string[] {
  if (!hasBraces(text)) return [text];
  const { values, truncated } = expandShellBraces(text, 64);
  return truncated ? text.split(/\s+/).flatMap((word) => (hasBraces(word) ? braceValues(word, { names: SENSITIVE_NAMES }).values : [word])) : values;
}

/** Longer than any path. A command can come here too, more than once. */
const LONGER_THAN_A_PATH = 4_096;

export const pathMatchesSensitivePattern = (asWritten: string): boolean =>
  (asWritten.length > LONGER_THAN_A_PATH ? remembered('protected name in', asWritten, () => namesSensitive(asWritten)) : namesSensitive(asWritten));

function namesSensitive(asWritten: string): boolean {
  const rawPath = inPlainLetters(asWritten);
  const isSensitive = (path: string): boolean => SENSITIVE_PATH_RE.test(path) || (path.includes('\\') && SENSITIVE_PATH_RE.test(path.replaceAll('\\', '/')));
  if (isSensitive(rawPath)) return true;
  for (const variant of withBracesWrittenOut(rawPath)) {
    if (variant !== rawPath && isSensitive(variant)) return true;
    if (/[*?[]/.test(variant) || /[@+!*?]\(/.test(variant)) {
      if (segmentsMatchSensitiveGlob(variant.replaceAll('\\', '/').split('/').filter((s) => s.length > 0 && s !== '.'))) return true;
    }
  }
  return false;
}

/** Whether a path or a command names something in `.git/hooks`, also as a pattern. */
export function namesGitHook(asWritten: string): boolean {
  const text = inPlainLetters(asWritten);
  if (IN_GIT_HOOKS_RE.test(text)) return true;
  if (!/[*?[{]|[@+!]\(/.test(text)) return false;
  return withBracesWrittenOut(text).some((variant) => {
    if (IN_GIT_HOOKS_RE.test(variant)) return true;
    const names = variant.split(/[\\/]+/).filter((name) => name.length > 0 && name !== '.');
    const isMeant = (pattern: string, name: string): boolean => extglobSegmentToConservativeGlobs(pattern).some((glob) => posixGlobMatchesSensitiveSegment(glob, name));
    return names.some((name, at) => {
      const next = names[at + 1];
      return next !== undefined && !(isOnlyWildcards(name) && isOnlyWildcards(next)) && isMeant(name, '.git') && isMeant(next, 'hooks');
    });
  });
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
        out.add(realPathOf(norm));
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
  /** Paths of rules, which are looked for. */
  ofRules: readonly string[] = [],
): string[] {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const rawExtracted = extractRawInputPaths(rawInput);
  const baseDirs = new Set<string>([workspaceRoot]);
  for (const wd of rawExtracted.workingDirs) {
    const normWd = normalizeCandidatePath(wd, workspaceRoot, homeDir);
    if (normWd) baseDirs.add(normWd);
  }
  const out = new Set<string>();
  const names = [...SENSITIVE_NAMES, ...ofRules];
  /** What was looked at by now, with the folder. The value of a variable can be long, and used again and again. */
  const seen = new Set<string>();
  const isNew = (what: 'path' | 'argument', text: string, cwd: string): boolean => seen.size < seen.add(`${what}\0${cwd}\0${text}`).size;
  const addPath = (raw: string, cwd: string, assignedMap: ReadonlyMap<string, readonly string[]>): void => {
    if (!isNew('path', raw, cwd)) return;
    const varExp = expandShellAssignedVars(raw, assignedMap, homeDir, cwd);
    const expandedInputs = [...new Set([raw, ...varExp.values])];
    for (const candidateInput of expandedInputs) {
      if (!candidateInput) continue;
      for (const variant of braceValues(candidateInput, { cwd, names }).values) {
        const norm = normalizeCandidatePath(variant, cwd, homeDir);
        if (!norm) continue;
        out.add(norm);
        try {
          out.add(realPathOf(norm));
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
      const walked = walkShellCommand(cmd, { cwd: startBase, readScripts: true, knownFolders, ...namesFor(cmd, names) });
      const assignedMap = buildShellAssignedVarMap(
        collectCombinedShellAssignments(walked.assignments, walked.programs),
        process.env,
      );
      seen.clear();
      if (cmd.includes('{') && cmd.includes('}')) {
        for (const rawTok of cmd.trim().split(/\s+/)) {
          if (rawTok.includes('{') && rawTok.includes('}')) {
            addPath(rawTok, startBase, assignedMap);
          }
        }
      }
      let withHidden: boolean | undefined;
      for (const prog of walked.programs) {
        const cwd = prog.cwd || startBase;
        if (
          prog.rawProgram
          && (/[/\\~]/.test(prog.rawProgram) || prog.rawProgram.startsWith('.') || isWindowsStylePath(prog.rawProgram))
        ) {
          addPath(prog.rawProgram, cwd, assignedMap);
        }
        const leftOut = ofRules.length > 0 ? leftOutBy(prog) : undefined;
        for (const [at, arg] of prog.args.entries()) {
          if (!arg || leftOut?.has(at) || !isNew('argument', arg, cwd)) continue;
          if (ofRules.length > 0 && prog.words[at + 1]?.hasUnquotedGlob) {
            withHidden ??= isHiddenMeant(walked.programs);
            for (const value of braceValues(arg, { cwd, names }).values) {
              const pattern = normalizeCandidatePath(value, cwd, homeDir);
              for (const rule of ofRules) if (pattern && meantByPattern(pattern, rule, withHidden) === rule) out.add(rule);
            }
          }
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
          return r.target.built ? onlyWhenRun(target) : folderUnknown(target);
        }
      }
    }
    if (!isAbsolute(prog.rawProgram) && prog.rawProgram.includes('/')) {
      return folderUnknown(prog.rawProgram);
    }
    if (OPAQUE_CWD_POLICY_IMPLICIT_PROGS.has(prog.program)) {
      return worksInUnknownFolder(prog.program);
    }
    if (!OPAQUE_CWD_POLICY_NON_PATH_PROGS.has(prog.program)) {
      for (let i = 0; i < prog.args.length; i += 1) {
        const arg = prog.args[i]!;
        const built = prog.words[i + 1]?.built ?? false;
        if (!arg || arg.startsWith('-')) continue;
        if (built || (!isAbsolute(arg) && !/^https?:\/\//i.test(arg) && !/^\d+$/.test(arg))) {
          return built ? onlyWhenRun(arg, prog.program) : folderUnknown(arg);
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
  noteLookPast();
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

/** Strip POSIX shell quotes and backslash escapes from a single owner never-run rule token. */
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
  const dotCollapsed = unquoted.replace(/\/{2,}/g, '/').replace(/(?<=\/)\.\//g, '');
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
            return onlyWhenRun(a, prog.program);
          }
          positionals.push({ text: a, built });
          continue;
        }
        if (built) {
          return onlyWhenRun(a, prog.program);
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
              if (prog.words[i + 2]?.built) return scriptOnlyWhenRun(prog.program);
              scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
            } else {
              return hasNothing(a, prog.program);
            }
          } else if (fileOpt) {
            sawScriptOpt = true;
            if (fileOpt.hasEq) {
              scriptFragments.push({ kind: 'file', path: fileOpt.eqValue ?? '', built });
            } else if (prog.args[i + 1] !== undefined) {
              const nextIdx = ++i;
              scriptFragments.push({ kind: 'file', path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
            } else {
              return hasNothing(a, prog.program);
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
            return cantTell(a, prog.program);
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
                if (prog.words[i + 2]?.built) return scriptOnlyWhenRun(prog.program);
                scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
              } else {
                return hasNothing('-e', prog.program);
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
                return hasNothing('-f', prog.program);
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
              return cantTell(`-${ch}`, prog.program);
            }
          }
        }
      }
      const checkScriptText = (scriptText: string, onlyFlagExec = false): string | undefined => {
        const sedAnalysis = analyzeSedScript(scriptText);
        if (sedAnalysis.hasExec) {
          return scriptUsesMore(prog.program);
        }
        if (!onlyFlagExec && sedAnalysis.unterminated) {
          return scriptStopsEarly(prog.program);
        }
        return undefined;
      };
      if (!sawScriptOpt && positionals.length > 0) {
        if (positionals[0]!.built) {
          return scriptOnlyWhenRun(prog.program);
        }
        const hit0 = checkScriptText(positionals[0]!.text);
        if (hit0) return hit0;
        if (sawBareShortInPlace) {
          const bsdMode = classifyBsdInPlaceSecondPositional(positionals.map((p) => p.text));
          if (bsdMode !== 'filename') {
            if (positionals[1]!.built) {
              return scriptOnlyWhenRun(prog.program);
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
          return !frag.path || frag.path === '-'
            ? runsFromElsewhere(prog.program)
            : frag.built ? onlyWhenRun(frag.path, prog.program) : folderUnknown(frag.path);
        }
        const resolvedScript = normalizeCandidatePath(frag.path, prog.cwd || walkCwd || workspaceRoot || process.cwd(), homeDir);
        if (resolvedScript && wasPathWrittenInCommand(resolvedScript, sedWriteState)) {
          return fileChangedBefore(frag.path);
        }
        const readRes = resolvedScript ? readTextFileBounded(resolvedScript, 256 * 1024) : { ok: false as const };
        if (!readRes.ok) {
          return fileUnchecked(frag.path, prog.program);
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
