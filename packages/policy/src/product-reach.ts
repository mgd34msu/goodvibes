import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';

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
  'permissions.setMode',
  'permissions.mode.set',
  'permissions.neverRun.remove',
  'permissions.rules.revoke',
  'secrets.set',
  'secrets.delete',
  'secrets.export',
  'drivers.setDefault',
  'drivers.setProvider',
  'modules.setEnabled',
  'daemon.update.install',
  'daemon.stop',
  'remote.pair',
  'remote.revoke',
]);

export function isModelNeverCapability(toolName: string): boolean {
  return MODEL_NEVER_CAPABILITIES.has(toolName.trim());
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
  'cwd',
  'working_dir',
  'workingDirectory',
];

const PRODUCT_BINARY_SEGMENT_RE = /^(?:(?:sudo(?:\s+-[a-zA-Z]+(?:\s+[^\s]+)?)*|env(?:\s+[A-Za-z_][A-Za-z0-9_]*=[^\s]+)*|nohup|nice(?:\s+-n\s+-?\d+)?|time|command|exec|xargs(?:\s+-[^\s]+)*)\s+)*(?:\/[^\s;|&(`"']*\/)?(?:goodvibes|goodvibes-agent|goodvibes-daemon)(?=$|\s)(.*)$/i;
const SAFE_PRODUCT_READONLY_SUBCMD_RE = /^\s*(?:--version|-v|-V|--help|-h|help)\s*$/;
const PRODUCT_HOME_LITERAL_RE = /(?:^|[\s/"'=<>(`;|&:])\.goodvibes(?:\/|$|[\s"'`;|&<>)\]}])|\$GOODVIBES_HOME\b|\$\{GOODVIBES_HOME\}/i;
const GIT_EXEC_CONFIG_RE = /\bgit\b[^\n]*(?:\s-c\s+["']?|\sconfig(?:\s+--[a-z-]+)*\s+["']?)(?:core\.hooksPath|core\.fsmonitor|core\.sshCommand|core\.pager|core\.editor|alias\.|filter\.|diff\.|merge\.|credential\.helper)/i;
const SSH_EXEC_OPT_RE = /\bssh\b[^\n]*(?:-o\s*(?:LocalCommand|ProxyCommand|RemoteCommand)|(?:localhost|127\.0\.0\.1|::1)\b)/i;
const PROC_SECRETS_RE = /\/proc\/(?:\d+|self|thread-self)\/(?:environ|cmdline|mem|maps|root(?:\/|$)|fd(?:\/|$))/i;
const DOCKER_HOME_MOUNT_RE = /\b(?:docker|podman)\b[^\n]*(?:(?:-v|--volume)(?:\s+|=)["']?(?:[^:\s"']*\.goodvibes|\/:~|\$HOME|\$\{HOME\}|~\/?:|\/:\/)|--mount(?:\s+|=)["']?[^\s"']*(?:src|source)=(?:[^,\s"']*\.goodvibes|\$HOME|\$\{HOME\}|~|\/(?:,|$)))/i;
const RECURSIVE_SEARCH_CMD_RE = /^(?:(?:sudo(?:\s+-[a-zA-Z]+(?:\s+[^\s]+)?)*|env(?:\s+[A-Za-z_][A-Za-z0-9_]*=[^\s]+)*|nohup|nice(?:\s+-n\s+-?\d+)?|time|command|exec)\s+)*(?:\/[^\s;|&(`"']*\/)?(find|rg|ripgrep|grep|ag|fd|tree|du|tar|rsync|cp)\b/i;
const SEARCH_TOOL_NAME_RE = /(?:^|:)(?:glob|grep|grep_search|find|find_by_name|find_files|search|ripgrep|ls|list_dir|list_directory|listdir)$/i;
const PATTERN_FIRST_SEARCH_CMDS = new Set(['rg', 'ripgrep', 'grep', 'ag', 'fd']);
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
    cmd === 'grep'
      ? 'iInlLvrRHhcwxFPqsauEobZ'
      : cmd === 'rg' || cmd === 'ripgrep'
        ? 'iInlLvHhcwxFPqsaSbuUFz'
        : cmd === 'fd'
          ? 'HIisLpaFlu0'
          : cmd === 'tree'
            ? 'adfghilnpqrstuxDFQ'
            : cmd === 'du'
              ? 'abchklmsxHLP'
              : 'iInlvHhcwxqsa';
  for (const ch of letters) {
    if (!allowedChars.includes(ch)) return false;
  }
  return true;
}

/**
 * Extract all verifiable command strings from polymorphic `rawInput` fields
 * (`command` string or `string[]`, `cmd` string or `string[]`, `script`, `commands`,
 * including nested `rawInput.metadata` objects such as OpenCode permission events).
 * For `commands` arrays, emits both each element and `commands.join(' && ')` so sequential
 * `cd` + search state across entries is preserved.
 */
export function extractCommandCandidatesFromRawInput(
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  if (!rawInput) return [];
  const out: string[] = [];
  const extractFromObj = (obj: Readonly<Record<string, unknown>>): void => {
    const pushVal = (val: unknown): void => {
      if (typeof val === 'string' && val.trim()) {
        out.push(val.trim());
      } else if (
        Array.isArray(val)
        && val.length > 0
        && val.every((el) => typeof el === 'string' && el.trim().length > 0)
      ) {
        out.push((val as string[]).join(' '));
      }
    };
    pushVal(obj['command']);
    pushVal(obj['cmd']);
    pushVal(obj['script']);
    if (Array.isArray(obj['commands'])) {
      const valid: string[] = [];
      for (const c of obj['commands'] as unknown[]) {
        if (typeof c === 'string' && c.trim()) {
          valid.push(c.trim());
          out.push(c.trim());
        }
      }
      if (valid.length > 1) {
        out.push(valid.join(' && '));
      }
    }
  };
  extractFromObj(rawInput);
  const meta = rawInput['metadata'];
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    extractFromObj(meta as Readonly<Record<string, unknown>>);
  }
  return [...new Set(out)];
}

function resolveDefaultGoodVibesHomes(env?: Readonly<Record<string, string | undefined>>): string[] {
  const homes = new Set<string>();
  const home = env?.['HOME']?.trim() || homedir();
  if (home) {
    for (const p of [join(home, '.goodvibes'), join(home, '.goodvibes', 'next')]) {
      homes.add(resolve(p));
      try { homes.add(resolvePathThroughSymlinks(p)); } catch { /* ignore */ }
    }
  }
  const envHome = env?.['GOODVIBES_HOME']?.trim();
  if (envHome) {
    homes.add(resolve(envHome));
    try { homes.add(resolvePathThroughSymlinks(envHome)); } catch { /* ignore */ }
  }
  return [...homes];
}

function normalizeCandidatePath(raw: string, baseDir: string, homeDir: string): string | null {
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
      const insideHome = relFromHome === '' || (!relFromHome.startsWith('..') && !isAbsolute(relFromHome));
      if (insideHome) return true;
      if (checkAncestry) {
        const relToHome = relative(target, gvHome);
        const isAncestorOfHome = relToHome === '' || (!relToHome.startsWith('..') && !isAbsolute(relToHome));
        if (isAncestorOfHome) return true;
      }
    }
  }
  return false;
}

function splitShellSegments(cmd: string): string[] {
  // Preserve `${VAR}` before splitting subshell/group delimiters
  const protectedVars = cmd.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '__GV_VAR_$1__');
  const normalized = protectedVars
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_VAR_([A-Za-z_][A-Za-z0-9_]*)__/g, '${$1}');
  return normalized
    .split(/(?:&&|\|\||[;|\r\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractRawInputPaths(rawInput?: Readonly<Record<string, unknown>>): { readonly paths: string[]; readonly workingDir?: string | undefined } {
  const paths: string[] = [];
  if (!rawInput) return { paths };
  let workingDir: string | undefined;
  const cwdVal = rawInput['cwd'] ?? rawInput['working_dir'] ?? rawInput['workingDirectory'];
  if (typeof cwdVal === 'string' && cwdVal.trim()) workingDir = cwdVal.trim();

  const walk = (obj: unknown, depth: number): void => {
    if (depth > 6 || !obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const el of obj) walk(el, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && PRODUCT_PATH_KEYS.includes(k)) {
        paths.push(v);
      } else if (Array.isArray(v) && (k === 'paths' || k === 'files' || k === 'targets')) {
        for (const item of v) {
          if (typeof item === 'string') paths.push(item);
        }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  walk(rawInput, 0);
  return { paths, workingDir };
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

  const rawExtracted = extractRawInputPaths(input.rawInput);
  const effectiveBase = rawExtracted.workingDir
    ? (normalizeCandidatePath(rawExtracted.workingDir, input.workspaceRoot, homeDir) ?? input.workspaceRoot)
    : input.workspaceRoot;

  // 1. Check all explicit & rawInput target paths (plus ancestry check for recursive search/glob/grep tools)
  const isSearchTool = SEARCH_TOOL_NAME_RE.test(input.toolName.trim());
  const allPaths = [...(input.targetPaths ?? []), ...rawExtracted.paths];
  for (const p of allPaths) {
    if (PRODUCT_HOME_LITERAL_RE.test(p)) {
      return { reachesProduct: true, reason: `Target path "${p}" reaches GoodVibes state directory.` };
    }
    const norm = normalizeCandidatePath(p, effectiveBase, homeDir);
    if (norm && pathTouchesOrContainsHome(norm, gvHomes, isSearchTool)) {
      return {
        reachesProduct: true,
        reason: isSearchTool
          ? `Search path "${p}" includes GoodVibes state directory.`
          : `Target path "${p}" resolves inside GoodVibes state directory.`,
      };
    }
  }

  // 2. Check shell commands segment-by-segment (tracking `cd` across segments!)
  const rawCommands: string[] = [];
  if (input.command) rawCommands.push(input.command);
  for (const c of extractCommandCandidatesFromRawInput(input.rawInput)) {
    rawCommands.push(c);
  }
  const allCmds = expandedCommands && expandedCommands.length > 0
    ? [...new Set([...rawCommands, ...expandedCommands])]
    : [...new Set(rawCommands)];

  for (const cmd of allCmds) {
    const trimmed = cmd.trim();
    if (!trimmed) continue;

    // Whole-command checks for literal references and host-escape constructs
    if (PRODUCT_HOME_LITERAL_RE.test(trimmed)) {
      return { reachesProduct: true, reason: 'Command references GoodVibes state home (~/.goodvibes).' };
    }
    if (PROC_SECRETS_RE.test(trimmed)) {
      return { reachesProduct: true, reason: 'Command inspects /proc process memory, root, or environment.' };
    }
    if (GIT_EXEC_CONFIG_RE.test(trimmed)) {
      return { reachesProduct: true, reason: 'Command sets git execution/hook config override.' };
    }
    if (SSH_EXEC_OPT_RE.test(trimmed)) {
      return { reachesProduct: true, reason: 'Command uses ssh LocalCommand/ProxyCommand or targets localhost.' };
    }
    if (DOCKER_HOME_MOUNT_RE.test(trimmed)) {
      return { reachesProduct: true, reason: 'Container command mounts host home or GoodVibes directory.' };
    }

    let cmdBase = effectiveBase;
    const segments = splitShellSegments(trimmed);
    for (const seg of segments) {
      // 2a. GoodVibes product binary invocation per segment (allow ONLY strict `--version`/`--help` with zero extra args)
      const binMatch = PRODUCT_BINARY_SEGMENT_RE.exec(seg);
      if (binMatch) {
        const rest = binMatch[1] ?? '';
        if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(rest)) {
          return { reachesProduct: true, reason: 'Command invokes GoodVibes product binary.' };
        }
        continue;
      }

      // 2b. Track `cd` (including bare `cd`, `cd --`, `cd -P`, `cd -L`, `cd -e`, `cd -P <dir>`) across sequential segments
      const segTokens = seg.split(/\s+/).filter(Boolean);
      if (segTokens[0] === 'cd') {
        let dest: string | undefined;
        let afterOpts = false;
        for (let ci = 1; ci < segTokens.length; ci += 1) {
          const ct = segTokens[ci]!.replace(/^["']|["']$/g, '');
          if (!ct) continue;
          if (!afterOpts && ct === '--') {
            afterOpts = true;
            continue;
          }
          if (!afterOpts && /^-[PLe]+$/.test(ct)) {
            continue;
          }
          dest = ct;
          break;
        }
        const nextBase = normalizeCandidatePath(dest ?? '~', cmdBase, homeDir);
        if (nextBase) {
          cmdBase = nextBase;
          if (pathTouchesOrContainsHome(cmdBase, gvHomes, false)) {
            return { reachesProduct: true, reason: `Command changes directory into GoodVibes state home (${dest ?? '~'}).` };
          }
        }
        continue;
      }

      // 2c. Inspect every token (including command-position & glued redirections like `<sneaky.db`, `cat<sneaky.db`, `2>>file`, and `key=val` values)
      const recMatch = RECURSIVE_SEARCH_CMD_RE.exec(seg);
      const isRecursiveSeg = Boolean(recMatch);
      const recCmd = recMatch?.[1]?.toLowerCase() ?? '';
      // Split glued redirections such as `cat<sneaky.db` or `echo>sneaky.db` into separate tokens while preserving `file://`
      const normalizedSeg = seg.replace(/([^\s<>])(\d*(?:<<|>>|<>|<|>|&>|>&))([^\s<>])/g, '$1 $2 $3');
      const rawTokens = normalizedSeg.split(/\s+/).filter(Boolean);

      for (let i = 0; i < rawTokens.length; i += 1) {
        const rawTok = rawTokens[i]!;
        const tok = rawTok.replace(/^["']|["']$/g, '');
        if (!tok) continue;
        const redirStripped = tok.replace(/^(?:\d*(?:<<|>>|<>|<|>)|&>|>&)+/, '').replace(/^["']|["']$/g, '');
        const wasRedir = redirStripped !== tok;
        // Skip command binary at index 0 UNLESS it was a redirection (e.g. `<sneaky.db cat`)
        if (i === 0 && !wasRedir) continue;

        const candidatesToCheck: string[] = [];
        if (wasRedir) {
          if (redirStripped) candidatesToCheck.push(redirStripped);
        } else {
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
          }
        }

        for (const clean of candidatesToCheck) {
          if (!clean) continue;
          const norm = normalizeCandidatePath(clean, cmdBase, homeDir);
          if (norm && pathTouchesOrContainsHome(norm, gvHomes, isRecursiveSeg)) {
            return { reachesProduct: true, reason: `Command argument "${clean}" reaches GoodVibes state directory.` };
          }
        }
      }

      // 2d. Recursive command with implicit cwd (e.g. `cd ~ && rg foo`, `cd ~ && grep -r token`, `cd ~ && find -name '*.db'`, `cd ~ && tree -L 3`)
      // Structurally: when `cmdBase` already covers a GoodVibes home, a positional argument ONLY narrows
      // the search away from `cmdBase` if it is a genuine path candidate (contains `/`, starts with `~`/`$HOME`/`.`,
      // or resolves to an existing filesystem path outside `gvHomes`) — never a numeric flag value, glob, or pattern!
      if (isRecursiveSeg && pathTouchesOrContainsHome(cmdBase, gvHomes, true)) {
        const recIdx = rawTokens.findIndex((t) => basename(t.replace(/^["']|["']$/g, '')).toLowerCase() === recCmd);
        const argsAfterCmd = recIdx >= 0 ? rawTokens.slice(recIdx + 1) : rawTokens.slice(1);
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
              const isPatternFlag = recCmd === 'fd'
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
          // tree/du/tar/rsync/cp: fail closed on any non-boolean flag (skipping its value token) and require a genuine narrowing path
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
      }
    }
  }

  return { reachesProduct: false };
}
