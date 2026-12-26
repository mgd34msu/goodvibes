import { firstChars } from '@goodvibes/contracts';
import { readTextFileBounded } from './command-expansion.ts';
import {
  DB_NESTED_INCLUDE_RE,
  getDbClientNonSqlShortValueChars,
  getDbClientNonSqlValueFlags,
  getDbClientSafeBoolShortChars,
  isDbClientSafeBoolFlag,
  MYSQL_INCLUDE_RE,
  mysqlTextHasDirectExec,
  PSQL_INCLUDE_RE,
  psqlTextHasDirectExec,
  SQLITE_READ_DOT_RE,
  SQLITE_TWO_ARG_VALUE_FLAGS,
  sqliteTextHasDirectExecOrUnsafeDot,
} from './db-client-flags.ts';
import {
  expandShellAssignedVars,
  normalizeCandidatePath,
  type ProductReachResult,
  type SameCommandWriteState,
  shellPathCandidateReachesHomes,
  wasPathWrittenInCommand,
} from './product-reach-paths.ts';
import { matchesLongOpt, matchLongOpt } from './shell-ast/fetch-write-flags.ts';
import { canDynamicWordBeFlag, canDynamicWordBePlusCmd, type GlobHint } from './shell-ast/option-flag-specs.ts';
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
const VIM_VALUE_SHORT_CHARS: ReadonlySet<string> = new Set(['i', 'T', 'w', 'W', 't']);
const VIM_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'R', 'M', 'm', 'b', 'C', 'N', 'V', 'v', 'n', 'Z', 'd', 'y', 'f', 'g', 'h', 'o', 'O', 'p', 'q', 'r', 'x', 'X', 'A', 'H', 'F', 'L',
]);
const VIM_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set(['--startuptime', '--server', '--servername', '--log']);
const VIM_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--clean', '--version', '--help', '--nofork', '--not-a-term', '--noplugin', '--literal', '--embed', '--api-info',
]);

const CMAKE_VALUE_SHORT_FLAGS: ReadonlySet<string> = new Set(['-S', '-B', '-G', '-T', '-A', '-D', '-U']);
const CMAKE_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--toolchain', '--install-prefix', '--preset', '--trace-source', '--trace-redirect',
]);
const CMAKE_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--version', '--help', '--help-full', '--help-manual-list', '--help-command-list',
  '--help-module-list', '--help-policy-list', '--help-property-list', '--help-variable-list',
  '--system-information', '--debug-trycompile', '--debug-output', '--debug-find',
  '--trace', '--trace-expand', '--warn-uninitialized', '--no-warn-unused-cli',
  '--check-system-vars', '--fresh', '--list-presets', '--log-context',
]);
const CMAKE_SAFE_BOOL_SINGLE_DASH_FLAGS: ReadonlySet<string> = new Set([
  '-L', '-LA', '-LH', '-N', '-Wdev', '-Wno-dev', '-Wdeprecated', '-Wno-deprecated', '-Werror', '-Wno-error',
]);

const ED_FAMILY_CMDS: ReadonlySet<string> = new Set(['ed', 'red']);
const DB_SHELL_ESCAPE_CMDS: ReadonlySet<string> = new Set([
  'sqlite3', 'duckdb', 'psql', 'mysql', 'mariadb', 'mongosh', 'mongo',
]);

function hasStdinRedirect(redirects: readonly ShellRedirect[] | undefined): boolean {
  for (const r of redirects ?? []) {
    const fdMatch = /^(\d+)/.exec(r.operator);
    if (fdMatch && fdMatch[1] !== '0') continue;
    const op = stripRedirectFdPrefix(r.operator);
    if (op === '<' || op === '<<<' || op === '<<' || op === '<<-' || op === '<>') {
      return true;
    }
  }
  return false;
}

function inspectDbExecScriptFile(
  name: string,
  rawPath: string | undefined,
  built: boolean,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[] | undefined,
  writeState?: SameCommandWriteState,
  collectedPayloads?: string[],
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
  collectedPayloads?.push(readRes.content);
  return null;
}

function dbClientTextHasDirectExec(name: string, text: string): boolean {
  if (name === 'sqlite3' || name === 'duckdb') return sqliteTextHasDirectExecOrUnsafeDot(text, name === 'duckdb');
  if (name === 'psql') return psqlTextHasDirectExec(text);
  if (name === 'mysql' || name === 'mariadb') return mysqlTextHasDirectExec(text);
  return false;
}

function checkDbClientInlineText(
  name: string,
  text: string,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[] | undefined,
  writeState?: SameCommandWriteState,
  collectedPayloads?: string[],
): ProductReachResult | null {
  if (dbClientTextHasDirectExec(name, text)) {
    return {
      reachesProduct: true,
      reason: `Command "${name}" executes shell/file meta-command "${firstChars(text, 64)}".`,
    };
  }
  if (name === 'sqlite3' || name === 'duckdb') {
    for (const m of text.matchAll(SQLITE_READ_DOT_RE)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState, collectedPayloads);
      if (hit) return hit;
    }
  } else if (name === 'psql') {
    for (const m of text.matchAll(PSQL_INCLUDE_RE)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState, collectedPayloads);
      if (hit) return hit;
    }
  } else if (name === 'mysql' || name === 'mariadb') {
    for (const m of text.matchAll(MYSQL_INCLUDE_RE)) {
      const hit = inspectDbExecScriptFile(name, m[1]?.trim(), false, cmdBase, homeDir, gvHomes, writeState, collectedPayloads);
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
  argGlobFlags: readonly GlobHint[] | undefined,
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
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), argGlobFlags?.[i])) {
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
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), argGlobFlags?.[i])) {
        return { reachesProduct: true, reason: `Command "${name}" uses dynamic or globbed option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (matchesLongOpt(a, '--filter', 3)) {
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
    if (name === 'mongosh' || name === 'mongo') {
      const MONGO_SAFE_QUERY_FLAGS = new Set(['--version', '--help', '-h', '--build-info']);
      const isReadOnlyQuery =
        !hasPipedStdin
        && !hasStdinRedirect(redirects)
        && args.length > 0
        && args.every((a, idx) => !argBuiltFlags?.[idx] && !argGlobFlags?.[idx] && MONGO_SAFE_QUERY_FLAGS.has(a));
      if (isReadOnlyQuery) return null;
      return {
        reachesProduct: true,
        reason: `Command "${name}" embeds an arbitrary JavaScript/Node.js runtime capable of executing host commands or reading files.`,
      };
    }
    const PSQL_SET_VAR_CMD_RE = /\\(?:set|gset|getenv|prompt)\b/i;
    const PSQL_VAR_REF_RE = /(?<!:):(?!:)(?:'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)/;
    let psqlHasSetVar = false;
    const psqlPayloads: string[] = [];
    const collectedForPsql = name === 'psql' ? psqlPayloads : undefined;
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
        if (name === 'psql') psqlPayloads.push(r.target.value);
        const hit = checkDbClientInlineText(name, r.target.value, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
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
          if (name === 'psql') psqlPayloads.push(body);
          const hit = checkDbClientInlineText(name, body, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
          if (hit) return hit;
        }
        for (const body of quotedBodies) {
          if (name === 'psql') psqlPayloads.push(body);
          const hit = checkDbClientInlineText(name, body, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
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
          collectedForPsql,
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
    let positionalIndex = 0;
    const isSqliteLike = name === 'sqlite3' || name === 'duckdb';
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(argBuiltFlags?.[i]);
      const glob = argGlobFlags?.[i];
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
        if (isSqliteLike && (flagName === '-A' || flagName === '--archive')) {
          return {
            reachesProduct: true,
            reason: `Command "${name}" performs archive file operations via ${flagName}.`,
          };
        }
        if (
          (name === 'mysql' || name === 'mariadb')
          && (
            matchLongOpt(a, '--pager', 4) !== null
            || matchLongOpt(a, '--tee', 4) !== null
            || matchLongOpt(a, '--defaults-file', 12) !== null
            || matchLongOpt(a, '--defaults-extra-file', 12) !== null
            || matchLongOpt(a, '--defaults-group-suffix', 12) !== null
          )
        ) {
          return {
            reachesProduct: true,
            reason: `Command "${name}" loads external config or invokes pager/tee via ${flagName}.`,
          };
        }
        if (name === 'psql' && (flagName === '-o' || matchLongOpt(a, '--output', 4) !== null || flagName === '-L' || matchLongOpt(a, '--log-file', 4) !== null)) {
          const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
          const valBuilt = eq > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
          if (eq < 0 && i + 1 < args.length) i += 1;
          const cleanedOut = (val ?? '').trim();
          if (
            valBuilt
            || cleanedOut.startsWith('|')
            || (gvHomes && cleanedOut && shellPathCandidateReachesHomes(cleanedOut, cmdBase, gvHomes, homeDir, false, valBuilt, undefined, true))
          ) {
            return {
              reachesProduct: true,
              reason: `Command "psql" redirects output to shell/protected target via ${flagName}.`,
            };
          }
          continue;
        }
        if (
          (isSqliteLike && (flagName === '-init' || flagName === '--init' || (name === 'duckdb' && (flagName === '-f' || flagName === '--f' || matchLongOpt(a, '--file', 4) !== null))))
          || (name === 'psql' && (flagName === '-f' || matchLongOpt(a, '--file', 4) !== null))
        ) {
          const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
          const valBuilt = eq > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
          if (eq < 0 && i + 1 < args.length) i += 1;
          const hit = inspectDbExecScriptFile(name, val, valBuilt, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
          if (hit) return hit;
          continue;
        }
        if (
          (isSqliteLike && (flagName === '-cmd' || flagName === '--cmd' || (name === 'duckdb' && (flagName === '-c' || flagName === '--c' || flagName === '-s' || flagName === '--s' || matchLongOpt(a, '--command', 4) !== null))))
          || (name === 'psql' && (flagName === '-c' || matchLongOpt(a, '--command', 4) !== null))
          || ((name === 'mysql' || name === 'mariadb') && (
            flagName === '-e'
            || matchLongOpt(a, '--execute', 4) !== null
            || matchLongOpt(a, '--init-command', 6) !== null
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
              if (name === 'psql') psqlPayloads.push(rv);
              const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
              if (hit) return hit;
            }
          }
          continue;
        }
        if (
          name === 'psql'
          && (flagName === '-v' || matchLongOpt(a, '--set', 4) !== null || matchLongOpt(a, '--variable', 4) !== null)
        ) {
          psqlHasSetVar = true;
          if (eq < 0 && i + 1 < args.length) i += 1;
          continue;
        }
        if (!isSqliteLike && !a.startsWith('--') && a.length > 2) {
          const clientShortValChars = getDbClientNonSqlShortValueChars(name);
          const clientSafeBoolShorts = getDbClientSafeBoolShortChars(name);
          for (let pos = 1; pos < a.length; pos += 1) {
            const ch = a[pos]!;
            const rem = a.slice(pos + 1);
            if (name === 'psql' && ch === 'f') {
              const val = rem.length > 0 ? rem : args[i + 1];
              const valBuilt = rem.length > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              const hit = inspectDbExecScriptFile(name, val, valBuilt, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
              if (hit) return hit;
              break;
            }
            if (name === 'psql' && (ch === 'o' || ch === 'L')) {
              const val = rem.length > 0 ? rem : args[i + 1];
              const valBuilt = rem.length > 0 ? built : Boolean(argBuiltFlags?.[i + 1] || argGlobFlags?.[i + 1]);
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              const cleanedOut = (val ?? '').trim();
              if (
                valBuilt
                || cleanedOut.startsWith('|')
                || (gvHomes && cleanedOut && shellPathCandidateReachesHomes(cleanedOut, cmdBase, gvHomes, homeDir, false, valBuilt, undefined, true))
              ) {
                return {
                  reachesProduct: true,
                  reason: `Command "psql" redirects output to shell/protected target via -${ch}.`,
                };
              }
              break;
            }
            if ((name === 'psql' && ch === 'c') || ((name === 'mysql' || name === 'mariadb') && ch === 'e')) {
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
                  if (name === 'psql') psqlPayloads.push(rv);
                  const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState, collectedForPsql);
                  if (hit) return hit;
                }
              }
              break;
            }
            if (name === 'psql' && ch === 'v') {
              psqlHasSetVar = true;
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              break;
            }
            if (clientShortValChars.has(ch)) {
              if (rem.length === 0 && i + 1 < args.length) i += 1;
              break;
            }
            if (!clientSafeBoolShorts.has(ch)) {
              if (rem.length === 0) prevFlagCouldTakeValue = true;
              break;
            }
          }
          continue;
        }
        if (eq < 0) {
          if (isSqliteLike && SQLITE_TWO_ARG_VALUE_FLAGS.has(flagName)) {
            i += Math.min(2, Math.max(0, args.length - 1 - i));
          } else if (getDbClientNonSqlValueFlags(name).has(flagName)) {
            if (i + 1 < args.length) i += 1;
          } else if (!isDbClientSafeBoolFlag(name, flagName)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      const resolvedPos = resolveDynamicDbArg(a, built);
      if (resolvedPos.unresolved && ((isSqliteLike && positionalIndex >= 1) || a.startsWith('.') || a.includes('\\'))) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" executes dynamic positional SQL or meta-command "${a}".`,
        };
      }
      for (const rv of resolvedPos.values) {
        const hit = checkDbClientInlineText(name, rv, cmdBase, homeDir, gvHomes, writeState);
        if (hit) return hit;
      }
      positionalIndex += 1;
    }
    if (
      name === 'psql'
      && (psqlHasSetVar || psqlPayloads.some((p) => PSQL_SET_VAR_CMD_RE.test(p)))
      && psqlPayloads.some((p) => PSQL_VAR_REF_RE.test(p))
    ) {
      return {
        reachesProduct: true,
        reason: 'Command "psql" interpolates dynamic/CLI variable into SQL or meta-command.',
      };
    }
    return null;
  }

  if (VIM_FAMILY_CMDS.has(name)) {
    const stdinSupplied = Boolean(hasPipedStdin) || hasStdinRedirect(redirects);
    if (name === 'ex' && stdinSupplied) {
      return {
        reachesProduct: true,
        reason: 'Editor "ex" executes Ex commands from stdin (supports !shell escape).',
      };
    }
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(argBuiltFlags?.[i]);
      const glob = argGlobFlags?.[i];
      if (!afterDash && a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (a === '-' && stdinSupplied) {
        return {
          reachesProduct: true,
          reason: `Editor "${name}" reads stdin input via "-".`,
        };
      }
      if (!afterDash && (canDynamicWordBeFlag(a, built, glob) || canDynamicWordBePlusCmd(a, built, glob))) {
        return { reachesProduct: true, reason: `Editor "${name}" uses dynamic or globbed option/command "${a}".` };
      }
      if (!afterDash && a.startsWith('+')) {
        return {
          reachesProduct: true,
          reason: `Editor "${name}" executes arbitrary Ex command via "${a}".`,
        };
      }
      if (!afterDash && a.startsWith('-') && a !== '-') {
        if (a.startsWith('--')) {
          if (
            a === '--cmd' || a.startsWith('--cmd=')
            || a === '--headless'
            || a === '--listen' || a.startsWith('--listen=')
            || a.startsWith('--remote')
          ) {
            return {
              reachesProduct: true,
              reason: `Editor "${name}" executes commands or loads external script/config via "${a}".`,
            };
          }
          if (!a.includes('=')) {
            if (VIM_VALUE_LONG_FLAGS.has(a)) {
              if (i + 1 < args.length) i += 1;
            } else if (!VIM_SAFE_BOOL_LONG_FLAGS.has(a)) {
              prevFlagCouldTakeValue = true;
            }
          }
          continue;
        }
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (ch === 'c' || ch === 'S' || ch === 'u' || ch === 'U' || ch === 's' || ch === 'e' || ch === 'E' || ch === 'l') {
            return {
              reachesProduct: true,
              reason: `Editor "${name}" executes commands or loads external script/config via "${a}".`,
            };
          }
          if (VIM_VALUE_SHORT_CHARS.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
          if (!VIM_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            if (pos === a.length - 1) prevFlagCouldTakeValue = true;
            break;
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
    if (hasStdinRedirect(redirects)) {
      return {
        reachesProduct: true,
        reason: `Editor "${name}" executes script commands from redirected stdin (supports !shell escape).`,
      };
    }
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), argGlobFlags?.[i])) {
        return { reachesProduct: true, reason: `Editor "${name}" uses dynamic or globbed option "${a}".` };
      }
    }
    return null;
  }

  if (name === 'cmake') {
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
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), argGlobFlags?.[i])) {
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
      if (!a.startsWith('-') || a === '-') continue;
      if (CMAKE_VALUE_SHORT_FLAGS.has(a)) {
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (a.length > 2 && CMAKE_VALUE_SHORT_FLAGS.has(a.slice(0, 2))) {
        continue;
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (CMAKE_VALUE_LONG_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!CMAKE_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      if (!CMAKE_SAFE_BOOL_SINGLE_DASH_FLAGS.has(a)) {
        prevFlagCouldTakeValue = true;
      }
    }
    return null;
  }

  if (name === 'man') {
    const MAN_SAFE_BOOL_LONG_FLAGS = new Set([
      '--apropos', '--whatis', '--where', '--path', '--location', '--where-cat', '--location-cat',
      '--all', '--global-apropos', '--ignore-case', '--match-case', '--names-only', '--regex',
      '--wildcard', '--local-file', '--no-hyphenation', '--nh', '--no-justification', '--nj',
      '--ascii', '--catman', '--debug', '--default', '--help', '--usage', '--version',
      '--warnings', '--no-subpages', '--troff', '--troff-device', '--gxditview', '--ditroff', '--update',
    ]);
    const MAN_VALUE_LONG_FLAGS = new Set([
      '--manpath', '--locale', '--systems', '--extension', '--encoding', '--prompt', '--recode',
      '--sections',
    ]);
    const MAN_VALUE_SHORT_CHARS = new Set(['M', 'L', 'm', 'e', 'E', 'r', 'R', 'S', 's']);
    const MAN_SAFE_BOOL_SHORT_CHARS = new Set(['a', 'c', 'd', 'D', 'f', 'h', 'i', 'I', 'k', 'K', 'l', 't', 'T', 'u', 'V', 'w', 'W', 'X', 'Z', '7']);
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
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), argGlobFlags?.[i])) {
        return { reachesProduct: true, reason: `Command "man" uses dynamic or globbed option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (
        matchesLongOpt(a, '--pager', 5)
        || matchesLongOpt(a, '--html', 4)
        || matchesLongOpt(a, '--config-file', 4)
        || matchesLongOpt(a, '--preprocessor', 5)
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
        // `-T[DEVICE]` and `-X[RESOLUTION]` take optional attached arguments only (never `argv[i+1]`).
        if (ch === 'T' || ch === 'X') {
          break;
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
