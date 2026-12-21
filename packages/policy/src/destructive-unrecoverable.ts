import { homedir } from 'node:os';
import { readTextFileBounded } from './command-expansion.ts';
import {
  getDbClientNonSqlShortValueChars,
  getDbClientNonSqlValueFlags,
  getDbClientSafeBoolShortChars,
  isDbClientSafeBoolFlag,
  MYSQL_INCLUDE_RE,
  PSQL_INCLUDE_RE,
  REDIS_CLI_SAFE_BOOL_FLAGS,
  REDIS_CLI_VALUE_FLAGS,
  SQL_SCRIPT_INCLUDE_RE,
  SQLITE_READ_DOT_RE,
  SQLITE_TWO_ARG_VALUE_FLAGS,
  stripSqlCommentsBothModes,
  stripSqlCommentsVariants,
} from './db-client-flags.ts';
import { normalizeCandidatePath } from './product-reach.ts';
import { type SameCommandWriteState, wasPathWrittenInCommand } from './product-reach-paths.ts';
import { matchLongOpt } from './shell-ast/fetch-write-flags.ts';
import { canDynamicWordBeFlag, skipContainerGlobalFlags, type GlobHint } from './shell-ast/option-flag-specs.ts';
import type { ShellRedirect } from './shell-ast/parser.ts';
import { stripRedirectFdPrefix } from './shell-ast/tokenizer.ts';
import { FIND_TWO_ARG_PREDICATES, isFindOneArgPredicate } from './shell-ast/walk-types.ts';

export interface ExpandedArgTokenLike {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
  readonly hasUnquotedGlob?: GlobHint | undefined;
}

export interface DbUnrecoverableInspectContext {
  readonly cwd?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly writeState?: SameCommandWriteState | undefined;
  readonly cwdOpaque?: boolean | undefined;
  readonly redirects?: readonly ShellRedirect[] | undefined;
  readonly hasPipedStdin?: boolean | undefined;
}

export const UNRECOVERABLE_DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach',
  'mongo', 'mongosh', 'redis-cli', 'valkey-cli', 'duckdb', 'cqlsh',
]);

const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:(?:global\s+|local\s+)?temporary\s+table|temp\s+table|materialized\s+view|table|database|schema|collection|index|view|keyspace)|truncate\s+(?:table\s+)?[`"\w]|delete\s+from\s+(?:only\s+)?[`"[\w]|flushall|flushdb|dropdatabase\s*(?:\(|:)|dropindexes\s*(?:\(|:)|dropallusersfromdatabase\s*(?:\(|:))|\.\s*(?:drop|dropindex|dropindexes|deletemany|deleteone|remove|bulkwrite|findoneanddelete|dropuser|dropallusers|droprole|dropallroles)\s*\(|\{\s*["']?drop["']?\s*:/i;

const PSQL_SET_VAR_CMD_RE = /\\(?:set|gset|getenv|prompt)\b/i;

const DB_SCRIPT_FILE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--file', '-i', '--input-file', '-init', '--init',
]);

const DB_SQL_OR_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--command', '-e', '--execute', '--eval', '-q', '--query', '-Q',
  ...DB_SCRIPT_FILE_FLAGS, '-cmd', '--cmd', '--init-command',
]);

function isDbScriptFileFlag(p: string, flagName: string): boolean {
  if (p === 'sqlite3') return flagName === '-init' || flagName === '--init';
  if (p === 'duckdb') return flagName === '-init' || flagName === '--init' || flagName === '-f' || flagName === '--f' || flagName === '--file';
  if (p === 'psql') return flagName === '-f' || flagName === '--file';
  if (p === 'mysql' || p === 'mariadb') return false;
  return DB_SCRIPT_FILE_FLAGS.has(flagName);
}

function isDbSqlExecFlag(p: string, flagName: string): boolean {
  if (p === 'sqlite3') return flagName === '-cmd' || flagName === '--cmd';
  if (p === 'duckdb') {
    return (
      flagName === '-cmd'
      || flagName === '--cmd'
      || flagName === '-c'
      || flagName === '--c'
      || flagName === '--command'
      || flagName === '-s'
      || flagName === '--s'
    );
  }
  if (p === 'psql') return flagName === '-c' || flagName === '--command';
  if (p === 'mysql' || p === 'mariadb') return flagName === '-e' || flagName === '--execute' || flagName === '--init-command';
  return DB_SQL_OR_EXEC_VALUE_FLAGS.has(flagName);
}

function sqlHasUnrecoverableDdl(sql: string): boolean {
  for (const variant of stripSqlCommentsVariants(sql)) {
    if (UNRECOVERABLE_DB_RE.test(variant)) return true;
  }
  return false;
}

function normalizeDbArgTokenVariants(token: string): readonly string[] {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq < 0) return [token];
    const prefix = token.slice(0, eq + 1);
    const val = token.slice(eq + 1);
    return stripSqlCommentsVariants(val).map((v) => `${prefix}${v}`);
  }
  return stripSqlCommentsVariants(token);
}

export function normalizeSqlForUnrecoverableCheck(sql: string): string {
  // Unwrap MySQL/MariaDB executable conditional comments (`/*!50000 ... */`, `/*M!100000 ... */`)
  // and strip flat, backtick/bracket, and nested SQL comments cleanly.
  const variants = stripSqlCommentsVariants(sql);
  for (const variant of variants) {
    if (UNRECOVERABLE_DB_RE.test(variant)) return variant;
  }
  return stripSqlCommentsBothModes(sql).flat;
}

export function splitGitSubcommandOptions(
  sub: string | undefined,
  subArgs: readonly string[],
): { readonly optionArgs: readonly string[]; readonly pathArgs: readonly string[]; readonly hasDoubleDash: boolean } {
  const GIT_SUB_VAL_LONGS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['--exclude']),
    reset: new Set(['--pathspec-from-file']),
    checkout: new Set(['--conflict', '--pathspec-from-file', '--unified', '--inter-hunk-context', '--orphan']),
    switch: new Set(['--create', '--force-create', '--conflict', '--orphan']),
    restore: new Set(['--source', '--conflict', '--unified', '--inter-hunk-context', '--pathspec-from-file']),
    branch: new Set(['--sort', '--format', '--points-at', '--contains', '--no-contains', '--merged', '--no-merged']),
    push: new Set(['--repo', '--receive-pack', '--exec', '--push-option']),
    worktree: new Set([]),
  };
  const GIT_SUB_VAL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['e']),
    checkout: new Set(['b', 'B', 'U']),
    switch: new Set(['c', 'C']),
    restore: new Set(['s', 'U']),
    push: new Set(['o']),
  };
  const GIT_SUB_BOOL_LONGS = new Set([
    '--force', '--hard', '--merge', '--keep', '--soft', '--mixed', '--quiet', '--verbose',
    '--dry-run', '--no-dry-run', '--staged', '--no-staged', '--worktree', '--no-worktree',
    '--delete', '--all', '--mirror', '--prune', '--tags', '--atomic', '--set-upstream',
    '--discard-changes', '--detach', '--guess', '--no-guess', '--ignore-other-worktrees',
    '--recurse-submodules', '--no-recurse-submodules', '--progress', '--no-progress',
    '--no-verify', '--verify', '--follow-tags', '--signed', '--no-signed', '--thin', '--no-thin',
    '--ipv4', '--ipv6', '--porcelain', '--help',
  ]);
  const GIT_SUB_BOOL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['d', 'f', 'i', 'n', 'q', 'x', 'X']),
    reset: new Set(['q', 'p', 'N']),
    checkout: new Set(['q', 'f', 'm', 'l', 't', 'd', 'p']),
    switch: new Set(['f', 'm', 'q', 'd', 't']),
    restore: new Set(['S', 'W', 'q', 'p', 'm', '2', '3']),
    branch: new Set(['d', 'D', 'f', 'a', 'r', 'v', 'q', 'm', 'M', 'c', 'C', 'l', 't', 'u']),
    push: new Set(['f', 'd', 'q', 'v', 'u', 'n', '4', '6']),
    worktree: new Set(['f', 'q']),
  };
  const valLongs = sub ? GIT_SUB_VAL_LONGS[sub] : undefined;
  const valShorts = sub ? GIT_SUB_VAL_SHORTS[sub] : undefined;
  const boolShorts = sub ? GIT_SUB_BOOL_SHORTS[sub] : undefined;

  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const word = subArgs[i]!;
    if (word === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      return {
        optionArgs: subArgs.slice(0, i),
        pathArgs: subArgs.slice(i + 1),
        hasDoubleDash: true,
      };
    }
    prevFlagCouldTakeValue = false;
    if (!word.startsWith('-') || word === '-') continue;
    if (word.startsWith('--')) {
      if (!word.includes('=')) {
        if (valLongs?.has(word)) {
          if (i + 1 < subArgs.length) i += 1;
        } else if (!GIT_SUB_BOOL_LONGS.has(word)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (valShorts?.has(ch)) {
        if (pos === word.length - 1 && i + 1 < subArgs.length) i += 1;
        break;
      }
      if (!boolShorts?.has(ch)) {
        prevFlagCouldTakeValue = true;
        break;
      }
    }
  }
  return { optionArgs: subArgs, pathArgs: [], hasDoubleDash: false };
}

export function checkFindUnrecoverableArgs(
  args: readonly string[],
  argGlobFlags?: readonly GlobHint[],
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-delete' || canDynamicWordBeFlag(a, false, argGlobFlags?.[i])) {
      return 'permanent bulk deletion via "find -delete"';
    }
    if (FIND_TWO_ARG_PREDICATES.has(a)) {
      i += 2;
    } else if (isFindOneArgPredicate(a)) {
      i += 1;
    }
  }
  return undefined;
}

export function checkContainerUnrecoverableArgs(
  p: string,
  args: readonly string[],
  argGlobFlags?: readonly GlobHint[],
): string | undefined {
  const skipped = skipContainerGlobalFlags(args, undefined, argGlobFlags);
  if (skipped.dynamicToken !== undefined) {
    return `unrecoverable or globbed container option "${skipped.dynamicToken}" via "${p}"`;
  }
  const ci = skipped.subIdx;
  const sub = args[ci];
  const action = args[ci + 1];
  const rest = args.slice(ci + 2);
  const restGlobs = argGlobFlags?.slice(ci + 2);
  if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
    return `unrecoverable container volume loss via "${p} volume ${action}"`;
  }
  if (sub === 'system' && action === 'reset') {
    let isHelpOnly = false;
    let sawOther = false;
    for (let ri = 0; ri < rest.length; ri += 1) {
      const w = rest[ri]!;
      if (w === '--') break;
      if (canDynamicWordBeFlag(w, false, restGlobs?.[ri])) {
        sawOther = true;
        break;
      }
      if (w === '--help' || w === '-h') isHelpOnly = true;
      else sawOther = true;
    }
    if (!isHelpOnly || sawOther) {
      return `unrecoverable container state/volume reset via "${p} system reset"`;
    }
  }
  if (sub === 'system' && action === 'prune') {
    let prevFlagCouldTakeValue = false;
    for (let ri = 0; ri < rest.length; ri += 1) {
      const w = rest[ri]!;
      if (w === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (
        w === '--volumes'
        || (w.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(w))
        || canDynamicWordBeFlag(w, false, restGlobs?.[ri])
      ) {
        return `unrecoverable container volume prune via "${p} system prune --volumes"`;
      }
      if (w === '--filter') {
        if (ri + 1 < rest.length) ri += 1;
      } else if (w.startsWith('--') && !w.includes('=') && w !== '--all' && w !== '--force' && w !== '--help') {
        prevFlagCouldTakeValue = true;
      }
    }
  }
  return undefined;
}

function inspectDbScriptFile(
  p: string,
  rawPath: string | undefined,
  unresolved: boolean,
  ctx?: DbUnrecoverableInspectContext,
  collectedSqls?: string[],
): string | undefined {
  const cleaned = (rawPath ?? '').trim().replace(/^["']|["']$/g, '').trim();
  if (unresolved || !cleaned || cleaned === '-' || cleaned.startsWith('|') || /[$`]/.test(cleaned) || ctx?.cwdOpaque === true) {
    return `unrecoverable or unreadable database script "${cleaned || '-'}" via "${p}"`;
  }
  const cwd = ctx?.cwd ?? process.cwd();
  const homeDir = ctx?.homeDir ?? (process.env['HOME']?.trim() || homedir());
  const resolved = normalizeCandidatePath(cleaned, cwd, homeDir);
  if (!resolved) {
    return `unrecoverable or unreadable database script "${cleaned}" via "${p}"`;
  }
  if (ctx?.writeState && wasPathWrittenInCommand(resolved, ctx.writeState)) {
    return `database script "${cleaned}" modified in same command via "${p}"`;
  }
  const readRes = readTextFileBounded(resolved, 256 * 1024);
  if (!readRes.ok) {
    return `unreadable database script "${cleaned}" via "${p}"`;
  }
  if (sqlHasUnrecoverableDdl(readRes.content)) {
    return `unrecoverable database destruction in script "${cleaned}" via "${p}"`;
  }
  if (SQL_SCRIPT_INCLUDE_RE.test(readRes.content)) {
    return `nested database script include in "${cleaned}" via "${p}"`;
  }
  collectedSqls?.push(readRes.content);
  return undefined;
}

function inspectInlineSqlForIncludes(
  p: string,
  sqlText: string,
  unresolved: boolean,
  ctx?: DbUnrecoverableInspectContext,
  collectedSqls?: string[],
): string | undefined {
  if (p === 'sqlite3' || p === 'duckdb') {
    for (const m of sqlText.matchAll(SQLITE_READ_DOT_RE)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx, collectedSqls);
      if (hit) return hit;
    }
  }
  if (p === 'psql') {
    for (const m of sqlText.matchAll(PSQL_INCLUDE_RE)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx, collectedSqls);
      if (hit) return hit;
    }
  }
  if (p === 'mysql' || p === 'mariadb' || p === 'cqlsh') {
    for (const m of sqlText.matchAll(MYSQL_INCLUDE_RE)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx, collectedSqls);
      if (hit) return hit;
    }
  }
  if (p === 'mongo' || p === 'mongosh') {
    for (const m of sqlText.matchAll(/\bload\s*\(\s*([^)]*)\)/gi)) {
      const argExpr = m[1]?.trim() ?? '';
      const strMatch = /^(?:'([^']*)'|"([^"]*)")$/.exec(argExpr);
      if (!strMatch) {
        return `unrecoverable or dynamic script include load(${argExpr}) via "${p}"`;
      }
      const target = strMatch[1] ?? strMatch[2];
      const hit = inspectDbScriptFile(p, target, unresolved, ctx, collectedSqls);
      if (hit) return hit;
    }
  }
  return undefined;
}

function inspectDbStdinPayload(
  p: string,
  isRedisLike: boolean,
  ctx?: DbUnrecoverableInspectContext,
  collectedSqls?: string[],
): string | undefined {
  if (ctx?.hasPipedStdin) {
    return `unrecoverable or opaque database input via piped stdin to "${p}"`;
  }
  for (const r of ctx?.redirects ?? []) {
    const fdMatch = /^(\d+)/.exec(r.operator);
    if (fdMatch && fdMatch[1] !== '0') continue;
    const op = stripRedirectFdPrefix(r.operator);
    if (op !== '<' && op !== '<<<' && op !== '<<' && op !== '<<-' && op !== '<>') continue;
    if (isRedisLike) {
      return `unrecoverable or opaque Redis input via stdin (${op}) to "${p}"`;
    }
    if (op === '<<<') {
      if (r.target.built) {
        return `unrecoverable or dynamic database statement via here-string to "${p}"`;
      }
      if (sqlHasUnrecoverableDdl(r.target.value)) {
        return `unrecoverable database destruction via here-string to "${p}"`;
      }
      const incHit = inspectInlineSqlForIncludes(p, r.target.value, false, ctx, collectedSqls);
      if (incHit) return incHit;
      continue;
    }
    if (op === '<<' || op === '<<-') {
      const unquotedBodies = r.target.heredocBodies ?? [];
      const quotedBodies = r.target.quotedHeredocBodies ?? [];
      if (unquotedBodies.length === 0 && quotedBodies.length === 0) {
        return `unrecoverable or unreadable here-document input to "${p}"`;
      }
      for (const body of unquotedBodies) {
        if (/[$`]/.test(body)) {
          return `unrecoverable or dynamic database statement via here-document to "${p}"`;
        }
        if (sqlHasUnrecoverableDdl(body)) {
          return `unrecoverable database destruction via here-document to "${p}"`;
        }
        const incHit = inspectInlineSqlForIncludes(p, body, false, ctx, collectedSqls);
        if (incHit) return incHit;
      }
      for (const body of quotedBodies) {
        if (sqlHasUnrecoverableDdl(body)) {
          return `unrecoverable database destruction via here-document to "${p}"`;
        }
        const incHit = inspectInlineSqlForIncludes(p, body, false, ctx, collectedSqls);
        if (incHit) return incHit;
      }
      continue;
    }
    // `< file` or `<> file`
    const fileHit = inspectDbScriptFile(
      p,
      r.target.value,
      Boolean(r.target.built || r.target.hasUnquotedGlob),
      ctx,
      collectedSqls,
    );
    if (fileHit) return fileHit;
  }
  return undefined;
}

/**
 * Inspect expanded argument candidates and stdin redirections/pipes for database CLI clients
 * (`sqlite3`, `psql`, `mysql`, `mariadb`, `redis-cli`, `valkey-cli`, `duckdb`, `mongosh`,
 * `clickhouse-client`, `cqlsh`, etc.).
 * Detects destructive DDL/flush statements across shell-expanded variables, SQL comments,
 * here-strings, here-docs, `< file` redirects, and piped stdin; inspects local SQL script files
 * (`-f`/`--file`/`-i`/`--input-file`/`-init`/`--init`/`.read`/`\i`/`source`/`\.`/`load()`);
 * flags Redis Lua eval/pipe (`EVAL`/`EVALSHA`/`FCALL`/`SCRIPT LOAD`/`FUNCTION LOAD`/`--eval`/
 * `--eval-ldb`/`--ldb`/`--pipe`); and fails closed on dynamic/globbed flags, GNU long-option
 * prefixes, short-flag clusters, and `--` option-terminator desyncs.
 */
const PSQL_VAR_REF_RE = /(?<!:):(?!:)(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/g;

function inspectPsqlVariableInterpolation(
  sqlText: string,
  psqlVars: ReadonlyMap<string, string>,
  hasUnresolvedPsqlVar: boolean,
  ctx?: DbUnrecoverableInspectContext,
): string | undefined {
  const hasSetCmd = PSQL_SET_VAR_CMD_RE.test(sqlText);
  const hasVarRef = /(?<!:):(?!:)(?:'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)/.test(sqlText);
  if (!hasVarRef) return undefined;
  if (hasSetCmd || hasUnresolvedPsqlVar) {
    return 'unrecoverable or dynamic psql variable interpolation via "psql"';
  }
  if (psqlVars.size === 0) return undefined;
  let substitutedAny = false;
  const expanded = sqlText.replace(PSQL_VAR_REF_RE, (full, sq?: string, dq?: string, bare?: string) => {
    const varName = sq ?? dq ?? bare ?? '';
    const val = psqlVars.get(varName);
    if (val === undefined) return full;
    substitutedAny = true;
    return sq !== undefined ? `'${val}'` : dq !== undefined ? `"${val}"` : val;
  });
  if (!substitutedAny) return undefined;
  if (sqlHasUnrecoverableDdl(expanded)) {
    return 'unrecoverable database destruction via "psql"';
  }
  const incHit = inspectInlineSqlForIncludes('psql', expanded, false, ctx);
  if (incHit) return incHit;
  return undefined;
}

function collectPsqlStdinTexts(ctx?: DbUnrecoverableInspectContext): readonly string[] {
  const out: string[] = [];
  for (const r of ctx?.redirects ?? []) {
    const fdMatch = /^(\d+)/.exec(r.operator);
    if (fdMatch && fdMatch[1] !== '0') continue;
    const op = stripRedirectFdPrefix(r.operator);
    if (op === '<<<') {
      out.push(r.target.value);
    } else if (op === '<<' || op === '<<-') {
      for (const body of r.target.heredocBodies ?? []) out.push(body);
      for (const body of r.target.quotedHeredocBodies ?? []) out.push(body);
    }
  }
  return out;
}

export function checkDbClientUnrecoverableExpanded(
  p: string,
  expanded: { readonly combos: readonly (readonly ExpandedArgTokenLike[])[]; readonly truncated: boolean },
  ctx?: DbUnrecoverableInspectContext,
): string | undefined {
  const isRedisLike = p === 'redis-cli' || p === 'valkey-cli';
  const stdinCollectedSqls: string[] = [];
  const stdinHit = inspectDbStdinPayload(p, isRedisLike, ctx, p === 'psql' ? stdinCollectedSqls : undefined);
  if (stdinHit) return stdinHit;
  if (expanded.truncated) {
    return `unrecoverable or dynamic database statement via "${p}"`;
  }
  const isSqliteLike = p === 'sqlite3' || p === 'duckdb';
  const psqlStdinTexts = p === 'psql' ? [...collectPsqlStdinTexts(ctx), ...stdinCollectedSqls] : [];
  for (const combo of expanded.combos) {
    const joined = combo.map((it) => it.value).join(' ');
    if (
      sqlHasUnrecoverableDdl(joined)
      || combo.some((it) => normalizeDbArgTokenVariants(it.value).some((v) => UNRECOVERABLE_DB_RE.test(v)))
    ) {
      return `unrecoverable database destruction via "${p}"`;
    }
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    let positionalIndex = 0;
    const positionals: string[] = [];
    const psqlVars = new Map<string, string>();
    let hasUnresolvedPsqlVar = false;
    let psqlHasSetVar = false;
    const psqlInlineSqls: string[] = [];
    const psqlFileSqls = p === 'psql' ? ([] as string[]) : undefined;
    const recordPsqlVarAssignment = (rawAssign: string | undefined, unresolved: boolean): void => {
      psqlHasSetVar = true;
      if (unresolved || !rawAssign) {
        hasUnresolvedPsqlVar = true;
        return;
      }
      const eqIdx = rawAssign.indexOf('=');
      if (eqIdx <= 0) {
        hasUnresolvedPsqlVar = true;
        return;
      }
      psqlVars.set(rawAssign.slice(0, eqIdx), rawAssign.slice(eqIdx + 1));
    };
    for (let i = 0; i < combo.length; i += 1) {
      const item = combo[i]!;
      const v = item.value;
      if (!afterDash && v === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(v, item.built && item.unresolved, item.hasUnquotedGlob)) {
        return `unrecoverable or dynamic database option via "${p}"`;
      }
      if (!afterDash && v.startsWith('-') && v !== '-') {
        const eq = v.indexOf('=');
        const flagName = eq > 0 ? v.slice(0, eq) : v;
        if (isRedisLike) {
          if (
            matchLongOpt(v, '--eval', 4) !== null
            || matchLongOpt(v, '--eval-ldb', 7) !== null
            || matchLongOpt(v, '--ldb', 4) !== null
            || matchLongOpt(v, '--ldb-sync-mode', 6) !== null
            || flagName === '--pipe'
          ) {
            return `unrecoverable or opaque Redis Lua/pipe mode (${flagName}) via "${p}"`;
          }
          if (REDIS_CLI_VALUE_FLAGS.has(flagName)) {
            if (eq < 0 && i + 1 < combo.length) i += 1;
            continue;
          }
          if (item.unresolved) {
            return `unrecoverable or dynamic database statement via "${p}"`;
          }
          if (eq < 0 && !REDIS_CLI_SAFE_BOOL_FLAGS.has(flagName)) {
            prevFlagCouldTakeValue = true;
          }
          continue;
        }

        // Check `--init-command` before `--init` so `--init-command` is matched as SQL exec, not script file.
        // For `mysql`/`mariadb`, `--init` (6 chars) is a unique prefix of `--init-command`, whereas
        // for `sqlite3`/`duckdb`, `--init` is the script-file flag so require >= 7 chars (`--init-`).
        const initCmdOpt = matchLongOpt(v, '--init-command', p === 'mysql' || p === 'mariadb' ? 6 : 7);
        if (initCmdOpt !== null) {
          if (initCmdOpt.hasEq) {
            if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
            const incHit = inspectInlineSqlForIncludes(p, initCmdOpt.eqValue ?? '', false, ctx);
            if (incHit) return incHit;
          } else {
            const next = combo[i + 1];
            if (next) {
              if (next.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
              const incHit = inspectInlineSqlForIncludes(p, next.value, false, ctx);
              if (incHit) return incHit;
              i += 1;
            }
          }
          continue;
        }

        const isScriptFileLongPrefix =
          (p !== 'mysql' && p !== 'mariadb' && matchLongOpt(v, '--file', 4) !== null)
          || matchLongOpt(v, '--input-file', 5) !== null;
        if (isDbScriptFileFlag(p, flagName) || isScriptFileLongPrefix) {
          if (eq > 0) {
            const hit = inspectDbScriptFile(p, v.slice(eq + 1), item.unresolved, ctx, psqlFileSqls);
            if (hit) return hit;
          } else {
            const next = combo[i + 1];
            const hit = inspectDbScriptFile(p, next?.value, Boolean(next?.unresolved || next?.hasUnquotedGlob), ctx, psqlFileSqls);
            if (hit) return hit;
            if (next) i += 1;
          }
          continue;
        }

        const isSqlExecLongPrefix =
          matchLongOpt(v, '--command', 4) !== null
          || (p !== 'psql' && matchLongOpt(v, '--execute', 4) !== null)
          || matchLongOpt(v, '--eval', 4) !== null
          || matchLongOpt(v, '--query', 4) !== null;
        if (isDbSqlExecFlag(p, flagName) || isSqlExecLongPrefix) {
          if (eq > 0) {
            if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
            const sqlFrag = v.slice(eq + 1);
            if (p === 'psql') psqlInlineSqls.push(sqlFrag);
            const incHit = inspectInlineSqlForIncludes(p, sqlFrag, false, ctx, psqlFileSqls);
            if (incHit) return incHit;
          } else {
            const next = combo[i + 1];
            if (next) {
              if (next.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
              if (p === 'psql') psqlInlineSqls.push(next.value);
              const incHit = inspectInlineSqlForIncludes(p, next.value, false, ctx, psqlFileSqls);
              if (incHit) return incHit;
              i += 1;
            }
          }
          continue;
        }

        if (
          p === 'psql'
          && (flagName === '-v' || matchLongOpt(v, '--set', 4) !== null || matchLongOpt(v, '--variable', 4) !== null)
        ) {
          if (eq > 0) {
            recordPsqlVarAssignment(v.slice(eq + 1), item.unresolved);
          } else {
            const next = combo[i + 1];
            recordPsqlVarAssignment(next?.value, Boolean(next?.unresolved));
            if (next) i += 1;
          }
          continue;
        }

        if (isSqliteLike && SQLITE_TWO_ARG_VALUE_FLAGS.has(flagName)) {
          if (eq < 0) {
            i += Math.min(2, Math.max(0, combo.length - 1 - i));
          }
          continue;
        }

        const clientNonSqlValueFlags = getDbClientNonSqlValueFlags(p);
        if (clientNonSqlValueFlags.has(flagName)) {
          if (eq < 0 && i + 1 < combo.length) {
            i += 1;
          }
          continue;
        }

        // Short-flag cluster scanning (e.g. `psql -Xf drop.sql`, `mysql -Be "source x.sql"`),
        // skipping SQLite/DuckDB which use single-dash multi-letter option names (`-batch`, `-csv`).
        if (!isSqliteLike && !v.startsWith('--') && v.length > 2) {
          const clientShortValChars = getDbClientNonSqlShortValueChars(p);
          const clientSafeBoolShorts = getDbClientSafeBoolShortChars(p);
          for (let pos = 1; pos < v.length; pos += 1) {
            const ch = v[pos]!;
            const rem = v.slice(pos + 1);
            if ((ch === 'f' && p !== 'mysql' && p !== 'mariadb') || (ch === 'i' && p === 'sqlcmd')) {
              if (rem.length > 0) {
                const hit = inspectDbScriptFile(p, rem, item.unresolved, ctx, psqlFileSqls);
                if (hit) return hit;
              } else {
                const next = combo[i + 1];
                const hit = inspectDbScriptFile(p, next?.value, Boolean(next?.unresolved || next?.hasUnquotedGlob), ctx, psqlFileSqls);
                if (hit) return hit;
                if (next) i += 1;
              }
              break;
            }
            const isExecShortChar =
              (p === 'psql' && ch === 'c')
              || ((p === 'mysql' || p === 'mariadb') && ch === 'e')
              || (p !== 'psql' && p !== 'mysql' && p !== 'mariadb' && (ch === 'c' || ch === 'e' || ch === 'q' || ch === 'Q'));
            if (isExecShortChar) {
              if (rem.length > 0) {
                if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
                if (p === 'psql') psqlInlineSqls.push(rem);
                const incHit = inspectInlineSqlForIncludes(p, rem, false, ctx, psqlFileSqls);
                if (incHit) return incHit;
              } else {
                const next = combo[i + 1];
                if (next) {
                  if (next.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
                  if (p === 'psql') psqlInlineSqls.push(next.value);
                  const incHit = inspectInlineSqlForIncludes(p, next.value, false, ctx, psqlFileSqls);
                  if (incHit) return incHit;
                  i += 1;
                }
              }
              break;
            }
            if (p === 'psql' && ch === 'v') {
              if (rem.length > 0) {
                recordPsqlVarAssignment(rem, item.unresolved);
              } else {
                const next = combo[i + 1];
                recordPsqlVarAssignment(next?.value, Boolean(next?.unresolved));
                if (next) i += 1;
              }
              break;
            }
            if (clientShortValChars.has(ch)) {
              if (rem.length === 0 && i + 1 < combo.length) i += 1;
              break;
            }
            if (!clientSafeBoolShorts.has(ch)) {
              if (rem.length === 0) prevFlagCouldTakeValue = true;
              break;
            }
          }
          continue;
        }

        if (item.unresolved) {
          return `unrecoverable or dynamic database statement via "${p}"`;
        }
        if (eq < 0 && !isDbClientSafeBoolFlag(p, flagName)) {
          prevFlagCouldTakeValue = true;
        }
        continue;
      }
      if (item.unresolved) {
        if (
          isRedisLike
          || item.canSplit
          || v.includes('$(')
          || v.includes('`')
          || positionalIndex >= 1
        ) {
          return `unrecoverable or dynamic database statement via "${p}"`;
        }
      }
      if (positionalIndex >= 1) {
        const incHit = inspectInlineSqlForIncludes(p, v, item.unresolved, ctx);
        if (incHit) return incHit;
      }
      positionals.push(v);
      positionalIndex += 1;
    }
    if (p === 'psql') {
      const allPsqlPayloads = [...psqlInlineSqls, ...(psqlFileSqls ?? []), ...psqlStdinTexts];
      const sawPsqlSetCmd = allPsqlPayloads.some((sqlPayload) => PSQL_SET_VAR_CMD_RE.test(sqlPayload));
      for (const sqlPayload of allPsqlPayloads) {
        const varHit = inspectPsqlVariableInterpolation(
          sqlPayload,
          psqlVars,
          hasUnresolvedPsqlVar || sawPsqlSetCmd || psqlHasSetVar,
          ctx,
        );
        if (varHit) return varHit;
      }
    }
    if (isRedisLike && positionals.length > 0) {
      for (let pi = 0; pi < positionals.length; pi += 1) {
        const cmd = positionals[pi]!.toUpperCase();
        const nextCmd = (positionals[pi + 1] ?? '').toUpperCase();
        if (
          cmd === 'EVAL'
          || cmd === 'EVALSHA'
          || cmd === 'FCALL'
          || (cmd === 'SCRIPT' && nextCmd === 'LOAD')
          || (cmd === 'FUNCTION' && nextCmd === 'LOAD')
        ) {
          return `unrecoverable or opaque Redis Lua/script command "${cmd}" via "${p}"`;
        }
      }
    }
  }
  return undefined;
}
