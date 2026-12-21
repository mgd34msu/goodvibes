import { readTextFileBounded } from './command-expansion.ts';
import {
  expandShellAssignedVars,
  normalizeCandidatePath,
  type ProductReachResult,
  type SameCommandWriteState,
  shellPathCandidateReachesHomes,
  wasPathWrittenInCommand,
} from './product-reach-paths.ts';
import { matchesLongOpt, matchLongOpt } from './shell-ast/fetch-write-flags.ts';
import { canDynamicWordBeFlag } from './shell-ast/option-flag-specs.ts';
import type { ShellRedirect } from './shell-ast/parser.ts';
import { stripRedirectFdPrefix } from './shell-ast/tokenizer.ts';

const RG_VALUE_SHORT_CHARS: ReadonlySet<string> = new Set([
  'A', 'B', 'C', 'd', 'E', 'e', 'f', 'g', 'j', 'm', 'M', 'r', 't', 'T',
]);
const RG_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'b', 'c', 'F', 'h', 'H', 'i', 'I', 'l', 'L', 'n', 'N', 'o', 'p', 'P', 'q', 's', 'S', 'u', 'U', 'v', 'V', 'w', 'x', 'z', '0',
]);
const RG_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--after-context', '--before-context', '--context', '--context-separator', '--field-context-separator',
  '--field-match-separator', '--color', '--colors', '--dfa-size-limit', '--encoding', '--engine',
  '--file', '--glob', '--iglob', '--ignore-file', '--max-columns', '--max-count', '--max-depth',
  '--max-filesize', '--path-separator', '--pre-glob', '--regex-size-limit', '--regexp', '--replace',
  '--sort', '--sortr', '--threads', '--type', '--type-add', '--type-clear', '--type-not',
  '--hyperlink-format', '--hostname-bin',
]);
const RG_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--auto-hybrid-regex', '--binary', '--block-buffered', '--byte-offset', '--case-sensitive',
  '--column', '--count', '--count-matches', '--crlf', '--debug', '--files', '--files-with-matches',
  '--files-without-match', '--fixed-strings', '--follow', '--glob-case-insensitive', '--heading',
  '--help', '--hidden', '--ignore-case', '--ignore-file-case-insensitive', '--include-zero',
  '--invert-match', '--json', '--line-buffered', '--line-number', '--line-regexp', '--max-columns-preview',
  '--mmap', '--multiline', '--multiline-dotall', '--no-config', '--no-filename', '--no-heading',
  '--no-ignore', '--no-ignore-dot', '--no-ignore-exclude', '--no-ignore-files', '--no-ignore-global',
  '--no-ignore-messages', '--no-ignore-parent', '--no-ignore-vcs', '--no-line-number', '--no-messages',
  '--no-mmap', '--no-pcre2-unicode', '--no-require-git', '--no-unicode', '--null', '--null-data',
  '--one-file-system', '--only-matching', '--passthru', '--pcre2', '--pcre2-version', '--pretty',
  '--quiet', '--search-zip', '--smart-case', '--stats', '--stop-on-nonmatch', '--text', '--trace',
  '--trim', '--type-list', '--unrestricted', '--version', '--vimgrep', '--with-filename', '--word-regexp',
]);

const SPLIT_VALUE_SHORT_CHARS: ReadonlySet<string> = new Set(['a', 'b', 'C', 'l', 'n', 't']);
const SPLIT_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['d', 'e', 'u', 'x']);
const SPLIT_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--suffix-length', '--additional-suffix', '--bytes', '--line-bytes', '--lines', '--number', '--separator',
]);
const SPLIT_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--numeric-suffixes', '--hex-suffixes', '--elide-empty-files', '--unbuffered', '--verbose', '--help', '--version',
]);

const VIM_FAMILY_CMDS: ReadonlySet<string> = new Set([
  'vim', 'nvim', 'vi', 'view', 'vimdiff', 'gvim', 'ex', 'rview', 'rvim',
]);
const ED_FAMILY_CMDS: ReadonlySet<string> = new Set(['ed', 'red']);
const DB_SHELL_ESCAPE_CMDS: ReadonlySet<string> = new Set([
  'sqlite3', 'duckdb', 'psql', 'mysql', 'mariadb',
]);

const SQLITE_DIRECT_EXEC_RE = /(?:^|[\r\n])\s*\.(?:shell|system|open|output|once|load|excel|import|backup|restore|save|clone|cd|log)\b/i;
const PSQL_DIRECT_EXEC_RE = /(?:^|[\r\n])\s*\\(?:!|o\b|w\b|g\s*\||gexec\b|copy\b|cd\b|setenv\b|s\b)/i;
const MYSQL_DIRECT_EXEC_RE = /(?:^|[\r\n;])\s*(?:\\!|system\b|tee\b|pager\b)/i;
const DB_NESTED_INCLUDE_RE = /(?:^|[\r\n;])\s*(?:\\i[r]?\s+|\.read\s+|source\s+|\\\.\s+)/i;

function inspectDbExecScriptFile(
  name: string,
  rawPath: string | undefined,
  built: boolean,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[] | undefined,
  writeState?: SameCommandWriteState,
): ProductReachResult | null {
  const cleaned = (rawPath ?? '').trim().replace(/^["']|["']$/g, '').trim();
  if (built || !cleaned || cleaned === '-' || cleaned.startsWith('|') || /[$`]/.test(cleaned)) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" reads uninspectable database script "${cleaned || '-'}".`,
    };
  }
  if (gvHomes && shellPathCandidateReachesHomes(cleaned, cmdBase, gvHomes, homeDir, false, built, undefined, true)) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" script "${cleaned}" reaches GoodVibes state directory.`,
    };
  }
  const resolved = normalizeCandidatePath(cleaned, cmdBase, homeDir);
  if (!resolved) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" reads unresolvable database script "${cleaned}".`,
    };
  }
  if (writeState && wasPathWrittenInCommand(resolved, writeState)) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" executes database script "${cleaned}" modified in the same command.`,
    };
  }
  const readRes = readTextFileBounded(resolved, 256 * 1024);
  if (!readRes.ok) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" reads unreadable database script "${cleaned}".`,
    };
  }
  if (
    dbClientTextHasDirectExec(name, readRes.content)
    || DB_NESTED_INCLUDE_RE.test(readRes.content)
  ) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" script "${cleaned}" contains shell/file execution or nested include meta-command.`,
    };
  }
  return null;
}

function dbClientTextHasDirectExec(name: string, text: string): boolean {
  if (name === 'sqlite3' || name === 'duckdb') return SQLITE_DIRECT_EXEC_RE.test(text);
  if (name === 'psql') return PSQL_DIRECT_EXEC_RE.test(text);
  if (name === 'mysql' || name === 'mariadb') return MYSQL_DIRECT_EXEC_RE.test(text);
  return false;
}

function checkDbClientInlineText(
  name: string,
  text: string,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[] | undefined,
  writeState?: SameCommandWriteState,
): ProductReachResult | null {
  if (dbClientTextHasDirectExec(name, text)) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" executes shell/file meta-command "${text.slice(0, 64)}".`,
    };
  }
  if (name === 'sqlite3' || name === 'duckdb') {
    for (const m of text.matchAll(/(?:^|[\r\n])\s*\.read(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState);
      if (hit) return hit;
    }
  } else if (name === 'psql') {
    for (const m of text.matchAll(/(?:^|[\r\n])\s*\\i[r]?(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState);
      if (hit) return hit;
    }
  } else if (name === 'mysql' || name === 'mariadb') {
    for (const m of text.matchAll(/(?:^|[\r\n;])\s*(?:source\s+|\\\.\s*)([^\r\n;]+)/gi)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Fail closed on arbitrary subprocess/script execution options on common developer CLI tools
 * (`rg --pre`, `split --filter`, `sqlite3`/`duckdb`/`psql`/`mysql`/`mariadb` shell/file escapes,
 * `vim`/`nvim`/`vi`/`ex`/`ed` command/script execution, `cmake -P`/`--build`/`-E`, `man -P`/`--pager`/`-H`/`--html`).
 */
export function checkCliExecToolArgs(
  name: string,
  args: readonly string[],
  argBuiltFlags: readonly boolean[] | undefined,
  argGlobFlags: readonly boolean[] | undefined,
  cmdBase: string,
  homeDir: string,
  redirects?: readonly ShellRedirect[],
  hasPipedStdin?: boolean,
  writeState?: SameCommandWriteState,
  gvHomes?: readonly string[],
  assignedValues?: ReadonlyMap<string, readonly string[]>,
): ProductReachResult | null {
  if (name === 'rg' || name === 'ripgrep') {
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "${name}" uses dynamic or globbed option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (matchesLongOpt(a, '--pre', 5) || matchesLongOpt(a, '--hostname-bin', 6)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" executes arbitrary preprocessor/binary via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (RG_VALUE_LONG_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!RG_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let pos = 1; pos < a.length; pos += 1) {
        const ch = a[pos]!;
        if (RG_VALUE_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!RG_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    return null;
  }

  if (name === 'split' || name === 'gsplit') {
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "${name}" uses dynamic or globbed option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (matchesLongOpt(a, '--filter', 4)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" executes arbitrary shell command via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (SPLIT_VALUE_LONG_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!SPLIT_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let pos = 1; pos < a.length; pos += 1) {
        const ch = a[pos]!;
        if (SPLIT_VALUE_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!SPLIT_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    return null;
  }

  if (DB_SHELL_ESCAPE_CMDS.has(name)) {
    if (hasPipedStdin) {
      return {
        reachesProduct: true,
        reason: `Command "${name}" reads uninspectable commands/meta-commands from piped stdin.`,
      };
    }
    for (const r of redirects ?? []) {
      const fdMatch = /^(\d+)/.exec(r.operator);
      if (fdMatch && fdMatch[1] !== '0') continue;
      const op = stripRedirectFdPrefix(r.operator);
      if (op === '<<<') {
        if (r.target.built) {
          return {
            reachesProduct: true,
            reason: `Command "${name}" executes dynamic SQL via here-string.`,
          };
        }
        const hit = checkDbClientInlineText(name, r.target.value, cmdBase, homeDir, gvHomes, writeState);
        if (hit) return hit;
      } else if (op === '<<' || op === '<<-') {
        const unquotedBodies = r.target.heredocBodies ?? [];
        const quotedBodies = r.target.quotedHeredocBodies ?? [];
        if (unquotedBodies.length === 0 && quotedBodies.length === 0) {
          return {
            reachesProduct: true,
            reason: `Command "${name}" reads uninspectable here-document input.`,
          };
        }
        for (const body of unquotedBodies) {
          if (/[$`]/.test(body)) {
            return {
              reachesProduct: true,
              reason: `Command "${name}" executes dynamic SQL via here-document.`,
            };
          }
          const hit = checkDbClientInlineText(name, body, cmdBase, homeDir, gvHomes, writeState);
          if (hit) return hit;
        }
        for (const body of quotedBodies) {
          const hit = checkDbClientInlineText(name, body, cmdBase, homeDir, gvHomes, writeState);
          if (hit) return hit;
        }
      } else if (op === '<' || op === '<>') {
        const hit = inspectDbExecScriptFile(
          name,
          r.target.value,
          Boolean(r.target.built || r.target.hasUnquotedGlob),
          cmdBase,
          homeDir,
          gvHomes,
          writeState,
        );
        if (hit) return hit;
      }
    }

    const resolveDynamicDbArg = (rawVal: string, built: boolean): { readonly unresolved: boolean; readonly values: readonly string[] } => {
      if (!built) return { unresolved: false, values: [rawVal] };
      if (!assignedValues || assignedValues.size === 0 || !rawVal.includes('$')) {
        return { unresolved: true, values: [rawVal] };
      }
      const exp = expandShellAssignedVars(rawVal, assignedValues, homeDir, cmdBase);
      if (
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || exp.values.length === 0
        || exp.values.some((v) => v.includes('$') || v.includes('`'))
      ) {
        return { unresolved: true, values: [rawVal] };
      }
      return { unresolved: false, values: exp.values };
    };

    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    const isSqliteLike = name === 'sqlite3' || name === 'duckdb';
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(argBuiltFlags?.[i]);
      const glob = Boolean(argGlobFlags?.[i]);
      if (!afterDash && a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(a, built, glob)) {
        const resolved = glob ? { unresolved: true, values: [a] } : resolveDynamicDbArg(a, built);
        if (resolved.unresolved || resolved.values.some((v) => v.startsWith('-') && v !== '-')) {
          return { reachesProduct: true, reason: `Command "${name}" uses dynamic or globbed option "${a}".` };
        }
        for (const v of resolved.values) {
          const hit = checkDbClientInlineText(name, v, cmdBase, homeDir, gvHomes, writeState);
          if (hit) return hit;
        }
        continue;
      }
      if (!afterDash && a.startsWith('-') && a !== '-') {
        const eq = a.indexOf('=');
        const flagName = eq > 0 ? a.slice(0, eq) : a;
        if (
          (isSqliteLike && (flagName === '-init' || flagName === '--init'))
          || (!isSqliteLike && (flagName === '-f' || matchLongOpt(a, '--file', 4) !== null))
        ) {
          const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
          const valBuilt = eq > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
          if (eq < 0 && i + 1 < args.length) i += 1;
          const hit = inspectDbExecScriptFile(name, val, valBuilt, cmdBase, homeDir, gvHomes, writeState);
          if (hit) return hit;
          continue;
        }
        if (
          (isSqliteLike && (flagName === '-cmd' || flagName === '--cmd'))
          || (!isSqliteLike && (
            flagName === '-c'
            || flagName === '-e'
            || matchLongOpt(a, '--command', 4) !== null
            || matchLongOpt(a, '--execute', 4) !== null
            || matchLongOpt(a, '--init-command', 7) !== null
          ))
        ) {
          const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
          const valBuilt = eq > 0 ? built : Boolean(argBuiltFlags?.[i + 1]);
          if (eq < 0 && i + 1 < args.length) i += 1;
          if (val !== undefined) {
            const resolved = resolveDynamicDbArg(val, valBuilt);
            if (resolved.unresolved) {
              return {
                reachesProduct: true,
                reason: `Command "${name}" executes dynamic SQL via ${flagName}.`,
              };
            }
            for (const rv of resolved.values) {
              const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState);
              if (hit) return hit;
            }
          }
          continue;
        }
        if (!isSqliteLike && !a.startsWith('--') && a.length > 2) {
          for (let pos = 1; pos < a.length; pos += 1) {
            const ch = a[pos]!;
            const rem = a.slice(pos + 1);
            if (ch === 'f') {
              const val = rem.length > 0 ? rem : args[i + 1];
              const valBuilt = rem.length > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              const hit = inspectDbExecScriptFile(name, val, valBuilt, cmdBase, homeDir, gvHomes, writeState);
              if (hit) return hit;
              break;
            }
            if (ch === 'c' || ch === 'e') {
              const val = rem.length > 0 ? rem : args[i + 1];
              const valBuilt = rem.length > 0 ? built : Boolean(argBuiltFlags?.[i + 1]);
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              if (val !== undefined) {
                const resolved = resolveDynamicDbArg(val, valBuilt);
                if (resolved.unresolved) {
                  return {
                    reachesProduct: true,
                    reason: `Command "${name}" executes dynamic SQL via -${ch}.`,
                  };
                }
                for (const rv of resolved.values) {
                  const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState);
                  if (hit) return hit;
                }
              }
              break;
            }
            if ('hpUdPSFtLoRvT'.includes(ch)) {
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              break;
            }
          }
          continue;
        }
        if (eq < 0) {
          if (
            flagName === '-h' || flagName === '--host' || flagName === '-p' || flagName === '--port'
            || flagName === '-U' || flagName === '--username' || flagName === '-u' || flagName === '--user'
            || flagName === '-d' || flagName === '--dbname' || flagName === '--database'
            || flagName === '-P' || flagName === '--pset' || flagName === '-S' || flagName === '--socket'
            || flagName === '-v' || flagName === '--variable' || flagName === '--set'
            || flagName === '-o' || flagName === '--output' || flagName === '-L' || flagName === '--log-file'
            || flagName === '-separator' || flagName === '-nullvalue' || flagName === '-newline'
          ) {
            if (i + 1 < args.length) i += 1;
          } else if (flagName.startsWith('--')) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      const resolvedPos = resolveDynamicDbArg(a, built);
      for (const rv of resolvedPos.values) {
        const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState);
        if (hit) return hit;
      }
    }
    return null;
  }

  if (VIM_FAMILY_CMDS.has(name)) {
    let afterDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(argBuiltFlags?.[i]);
      const glob = Boolean(argGlobFlags?.[i]);
      if (!afterDash && a === '--') {
        afterDash = true;
        continue;
      }
      if (!afterDash && canDynamicWordBeFlag(a, built, glob)) {
        return { reachesProduct: true, reason: `Editor "${name}" uses dynamic or globbed option "${a}".` };
      }
      if (!afterDash && a.startsWith('+')) {
        return {
          reachesProduct: true,
          reason: `Editor "${name}" executes arbitrary Ex command via "${a}".`,
        };
      }
      if (!afterDash && a.startsWith('-') && a !== '-') {
        if (
          a === '-c' || a.startsWith('-c')
          || a === '--cmd' || a.startsWith('--cmd=')
          || a === '-S' || a.startsWith('-S')
          || a === '-u' || a.startsWith('-u')
          || a === '-s' || a.startsWith('-s')
          || a === '-l' || a.startsWith('-l')
          || a === '--headless'
          || a === '--listen' || a.startsWith('--listen=')
          || a.startsWith('--remote')
          || a === '-e' || a === '-E'
        ) {
          return {
            reachesProduct: true,
            reason: `Editor "${name}" executes commands or loads external script/config via "${a}".`,
          };
        }
        if (!a.startsWith('--') && a.length > 2) {
          for (let pos = 1; pos < a.length; pos += 1) {
            const ch = a[pos]!;
            if (ch === 'c' || ch === 'S' || ch === 'u' || ch === 's' || ch === 'e' || ch === 'E' || ch === 'l') {
              return {
                reachesProduct: true,
                reason: `Editor "${name}" executes commands or loads script via "${a}".`,
              };
            }
          }
        }
      }
    }
    return null;
  }

  if (ED_FAMILY_CMDS.has(name)) {
    if (hasPipedStdin) {
      return {
        reachesProduct: true,
        reason: `Editor "${name}" executes commands from piped stdin (supports !shell escape).`,
      };
    }
    for (const r of redirects ?? []) {
      const fdMatch = /^(\d+)/.exec(r.operator);
      if (fdMatch && fdMatch[1] !== '0') continue;
      const op = stripRedirectFdPrefix(r.operator);
      if (op === '<' || op === '<<<' || op === '<<' || op === '<<-' || op === '<>') {
        return {
          reachesProduct: true,
          reason: `Editor "${name}" executes script commands from redirected stdin (supports !shell escape).`,
        };
      }
    }
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Editor "${name}" uses dynamic or globbed option "${a}".` };
      }
    }
    return null;
  }

  if (name === 'cmake') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "cmake" uses dynamic or globbed option "${a}".` };
      }
      if (
        a === '-P' || a.startsWith('-P')
        || a === '-E'
        || a === '-C' || a.startsWith('-C')
        || a === '--build' || a.startsWith('--build=')
        || a === '--install' || a.startsWith('--install=')
        || a === '--workflow' || a.startsWith('--workflow=')
        || a === '--open' || a.startsWith('--open=')
      ) {
        return {
          reachesProduct: true,
          reason: `Command "cmake" executes script or build commands via ${a}.`,
        };
      }
    }
    return null;
  }

  if (name === 'man') {
    const MAN_SAFE_BOOL_LONG_FLAGS = new Set([
      '--apropos', '--whatis', '--where', '--path', '--location', '--where-cat', '--location-cat',
      '--all', '--global-apropos', '--ignore-case', '--match-case', '--names-only', '--regex',
      '--wildcard', '--local-file', '--no-hyphenation', '--no-justification', '--ascii', '--catman',
      '--debug', '--default', '--help', '--usage', '--version', '--warnings',
    ]);
    const MAN_VALUE_LONG_FLAGS = new Set([
      '--manpath', '--locale', '--systems', '--extension', '--encoding', '--prompt', '--recode',
      '--troff-device', '--sections', '--subpages',
    ]);
    const MAN_VALUE_SHORT_CHARS = new Set(['M', 'L', 'm', 'e', 'E', 'r', 'R', 'T', 'S', 's']);
    const MAN_SAFE_BOOL_SHORT_CHARS = new Set(['a', 'c', 'd', 'D', 'f', 'h', 'i', 'I', 'k', 'K', 'l', 't', 'u', 'V', 'w', 'W', 'Z', '7']);
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "man" uses dynamic or globbed option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (
        matchesLongOpt(a, '--pager', 5)
        || matchesLongOpt(a, '--html', 4)
        || matchesLongOpt(a, '--config-file', 6)
        || matchesLongOpt(a, '--preprocessor', 6)
      ) {
        return {
          reachesProduct: true,
          reason: `Command "man" executes arbitrary pager/browser/preprocessor via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (MAN_VALUE_LONG_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!MAN_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let pos = 1; pos < a.length; pos += 1) {
        const ch = a[pos]!;
        if (ch === 'P' || ch === 'H' || ch === 'C' || ch === 'p') {
          return {
            reachesProduct: true,
            reason: `Command "man" executes arbitrary pager/browser/config via ${a}.`,
          };
        }
        if (MAN_VALUE_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!MAN_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    return null;
  }

  return null;
}
