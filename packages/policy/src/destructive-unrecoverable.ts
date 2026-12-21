import { homedir } from 'node:os';
import { readTextFileBounded } from './command-expansion.ts';
import { normalizeCandidatePath } from './product-reach.ts';
import { type SameCommandWriteState, wasPathWrittenInCommand } from './product-reach-paths.ts';
import { matchLongOpt } from './shell-ast/fetch-write-flags.ts';
import { canDynamicWordBeFlag } from './shell-ast/option-flag-specs.ts';
import type { ShellRedirect } from './shell-ast/parser.ts';
import { stripRedirectFdPrefix } from './shell-ast/tokenizer.ts';
import { FIND_TWO_ARG_PREDICATES, isFindOneArgPredicate } from './shell-ast/walk-types.ts';

export interface ExpandedArgTokenLike {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
  readonly hasUnquotedGlob?: boolean | undefined;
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

const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:table|database|schema|collection|index|view|keyspace)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;

const CONTAINER_GLOBAL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['c', 'H', 'l']);
const CONTAINER_GLOBAL_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['D', 'v', 'h']);
const CONTAINER_GLOBAL_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--debug', '--tls', '--tlsverify', '--version', '--help', '--rootless-cni',
]);

const CONTAINER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-c', '-H', '-l',
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--transient-store', '--url', '--volumepath',
]);

const DB_SCRIPT_FILE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--file', '-i', '--input-file', '-init', '--init',
]);

const DB_SQL_OR_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--command', '-e', '--execute', '--eval', '-q', '--query', '-Q',
  ...DB_SCRIPT_FILE_FLAGS, '-cmd', '--cmd', '--init-command',
]);

const DB_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-p', '--port', '-U', '--username', '-u', '--user', '-d', '--dbname',
  '--database', '-P', '--password', '--pset', '-S', '--socket', '-F', '--field-separator',
  '--format', '-t', '--timeout', '--url', '--uri', '-n', '-a', '-s', '--separator',
  '-o', '--output', '-L', '--log-file', '-v', '--variable', '--set',
  '-R', '--record-separator', '-T', '--table-attr', '--defaults-file', '--defaults-extra-file',
  '--ssl-mode', '--ssl-ca', '--ssl-cert', '--ssl-key', '--protocol', '--default-character-set',
  '-separator', '-nullvalue', '-newline', '-vfs',
]);

const DB_NON_SQL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'h', 'p', 'U', 'u', 'd', 'P', 'S', 'F', 't', 'o', 'L', 'v', 'R', 'T', 's',
]);

const DB_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'A', 'b', 'B', 'E', 'g', 'G', 'H', 'l', 'n', 'N', 'q', 'r', 'V', 'w', 'W', 'x', 'X', 'z', '1',
]);

const DB_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--echo-all', '--echo-errors', '--echo-hidden', '--echo-queries', '--no-align', '--expanded',
  '--html', '--csv', '--json', '--tuples-only', '--quiet', '--single-transaction', '--single-step',
  '--no-psqlrc', '--no-readline', '--no-password', '--password', '--version', '--help',
  '--batch', '--raw', '--silent', '--skip-column-names', '--column-names', '--table', '--vertical',
  '--compress', '--force', '--auto-rehash', '--skip-auto-rehash', '--readonly', '--bail', '--header',
  '--noheader', '--list', '--line', '--markdown', '--box', '--tabs', '--ascii', '--readonly',
]);

const REDIS_CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '-p', '-s', '-a', '--pass', '--user', '-u', '--uri', '-n', '-r', '-i', '-d', '-D', '-3',
  '-X', '--rdb', '--pipe-timeout', '--cacert', '--cacertdir', '--cert', '--key', '--sni',
  '--pattern', '--memkeys-samples', '--ldb-sync-mode', '--cluster', '--count', '--scan-count',
  '--tls-ciphers', '--tls-ciphersuites', '--quoted-input', '--eval-ldb',
]);

const REDIS_CLI_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-c', '-x', '--raw', '--no-raw', '--csv', '--stat', '--latency', '--latency-history',
  '--latency-dist', '--lru-test', '--slave', '--replica', '--scan', '--bigkeys', '--memkeys',
  '--hotkeys', '--tls', '--insecure', '--askpass', '--no-auth-warning', '--verbose', '--help',
  '--version', '-v', '--resp3', '-2',
]);

const SQL_SCRIPT_INCLUDE_RE = /(?:^|[\r\n;])\s*(?:\\i[r]?\s+|\.read\s+|source\s+|\\\.\s+)|\bload\s*\(/i;

function normalizeDbArgTokenForUnrecoverableCheck(token: string): string {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq < 0) return token;
    return `${token.slice(0, eq + 1)}${normalizeSqlForUnrecoverableCheck(token.slice(eq + 1))}`;
  }
  return normalizeSqlForUnrecoverableCheck(token);
}

export function normalizeSqlForUnrecoverableCheck(sql: string): string {
  // Replace SQL block comments `/* ... */` and line comments (`-- ...` / `# ...`)
  // with a single space so obfuscated DDL like `DROP/*x*/TABLE` or `DROP -- x\nTABLE`
  // normalizes cleanly to `DROP TABLE`.
  return sql
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    .replace(/(?:--[^\r\n]*|#[^\r\n]*)/g, ' ');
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
  argGlobFlags?: readonly boolean[],
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-delete' || canDynamicWordBeFlag(a, false, Boolean(argGlobFlags?.[i]))) {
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
  argGlobFlags?: readonly boolean[],
): string | undefined {
  let ci = 0;
  let prevFlagCouldTakeValue = false;
  while (ci < args.length) {
    const opt = args[ci]!;
    if (opt === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        ci += 1;
        continue;
      }
      ci += 1;
      break;
    }
    if (canDynamicWordBeFlag(opt, false, Boolean(argGlobFlags?.[ci]))) {
      return `unrecoverable or globbed container option "${opt}" via "${p}"`;
    }
    if (!opt.startsWith('-') || opt === '-') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        ci += 1;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if (opt.startsWith('--')) {
      if (!opt.includes('=')) {
        if (CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt)) {
          ci += 2;
          continue;
        }
        if (!CONTAINER_GLOBAL_SAFE_BOOL_LONG_FLAGS.has(opt)) {
          prevFlagCouldTakeValue = true;
        }
      }
      ci += 1;
      continue;
    }
    // Parse short flag clusters char-by-char matching spf13/pflag:
    // `-Dl info` consumes `info`, `-Dlinfo` attaches `info` inline.
    let consumedNext = false;
    for (let j = 1; j < opt.length; j += 1) {
      const ch = opt[j]!;
      if (CONTAINER_GLOBAL_SHORT_VALUE_CHARS.has(ch)) {
        if (j === opt.length - 1) consumedNext = true;
        break;
      }
      if (!CONTAINER_GLOBAL_SAFE_BOOL_SHORT_CHARS.has(ch)) {
        if (j === opt.length - 1) prevFlagCouldTakeValue = true;
      }
    }
    ci += consumedNext ? 2 : 1;
  }
  const sub = args[ci];
  const action = args[ci + 1];
  const rest = args.slice(ci + 2);
  const restGlobs = argGlobFlags?.slice(ci + 2);
  if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
    return `unrecoverable container volume loss via "${p} volume ${action}"`;
  }
  if (sub === 'system' && action === 'prune') {
    for (let ri = 0; ri < rest.length; ri += 1) {
      const w = rest[ri]!;
      if (w === '--') break;
      if (
        w === '--volumes'
        || (w.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(w))
        || canDynamicWordBeFlag(w, false, Boolean(restGlobs?.[ri]))
      ) {
        return `unrecoverable container volume prune via "${p} system prune --volumes"`;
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
  const normalized = normalizeSqlForUnrecoverableCheck(readRes.content);
  if (UNRECOVERABLE_DB_RE.test(normalized)) {
    return `unrecoverable database destruction in script "${cleaned}" via "${p}"`;
  }
  if (SQL_SCRIPT_INCLUDE_RE.test(readRes.content)) {
    return `nested database script include in "${cleaned}" via "${p}"`;
  }
  return undefined;
}

function inspectInlineSqlForIncludes(
  p: string,
  sqlText: string,
  unresolved: boolean,
  ctx?: DbUnrecoverableInspectContext,
): string | undefined {
  if (p === 'sqlite3' || p === 'duckdb') {
    for (const m of sqlText.matchAll(/(?:^|[\r\n])\s*\.read(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx);
      if (hit) return hit;
    }
  }
  if (p === 'psql') {
    for (const m of sqlText.matchAll(/(?:^|[\r\n])\s*\\i[r]?(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx);
      if (hit) return hit;
    }
  }
  if (p === 'mysql' || p === 'mariadb' || p === 'cqlsh') {
    for (const m of sqlText.matchAll(/(?:^|[\r\n;])\s*(?:source\s+|\\\.\s*)([^\r\n;]+)/gi)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx);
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
      const hit = inspectDbScriptFile(p, target, unresolved, ctx);
      if (hit) return hit;
    }
  }
  return undefined;
}

function inspectDbStdinPayload(
  p: string,
  isRedisLike: boolean,
  ctx?: DbUnrecoverableInspectContext,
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
      const norm = normalizeSqlForUnrecoverableCheck(r.target.value);
      if (UNRECOVERABLE_DB_RE.test(r.target.value) || UNRECOVERABLE_DB_RE.test(norm)) {
        return `unrecoverable database destruction via here-string to "${p}"`;
      }
      const incHit = inspectInlineSqlForIncludes(p, r.target.value, false, ctx);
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
        const norm = normalizeSqlForUnrecoverableCheck(body);
        if (UNRECOVERABLE_DB_RE.test(body) || UNRECOVERABLE_DB_RE.test(norm)) {
          return `unrecoverable database destruction via here-document to "${p}"`;
        }
        const incHit = inspectInlineSqlForIncludes(p, body, false, ctx);
        if (incHit) return incHit;
      }
      for (const body of quotedBodies) {
        const norm = normalizeSqlForUnrecoverableCheck(body);
        if (UNRECOVERABLE_DB_RE.test(body) || UNRECOVERABLE_DB_RE.test(norm)) {
          return `unrecoverable database destruction via here-document to "${p}"`;
        }
        const incHit = inspectInlineSqlForIncludes(p, body, false, ctx);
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
export function checkDbClientUnrecoverableExpanded(
  p: string,
  expanded: { readonly combos: readonly (readonly ExpandedArgTokenLike[])[]; readonly truncated: boolean },
  ctx?: DbUnrecoverableInspectContext,
): string | undefined {
  const isRedisLike = p === 'redis-cli' || p === 'valkey-cli';
  const stdinHit = inspectDbStdinPayload(p, isRedisLike, ctx);
  if (stdinHit) return stdinHit;
  if (expanded.truncated) {
    return `unrecoverable or dynamic database statement via "${p}"`;
  }
  const isSqliteLike = p === 'sqlite3' || p === 'duckdb';
  for (const combo of expanded.combos) {
    const joined = combo.map((it) => it.value).join(' ');
    const normalizedJoined = combo.map((it) => normalizeDbArgTokenForUnrecoverableCheck(it.value)).join(' ');
    if (UNRECOVERABLE_DB_RE.test(joined) || UNRECOVERABLE_DB_RE.test(normalizedJoined)) {
      return `unrecoverable database destruction via "${p}"`;
    }
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    let positionalIndex = 0;
    const positionals: string[] = [];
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
      if (!afterDash && canDynamicWordBeFlag(v, item.built && item.unresolved, Boolean(item.hasUnquotedGlob))) {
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
        const initCmdOpt = matchLongOpt(v, '--init-command', 7);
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
          matchLongOpt(v, '--file', 4) !== null
          || matchLongOpt(v, '--input-file', 5) !== null;
        if (DB_SCRIPT_FILE_FLAGS.has(flagName) || isScriptFileLongPrefix) {
          if (eq > 0) {
            const hit = inspectDbScriptFile(p, v.slice(eq + 1), item.unresolved, ctx);
            if (hit) return hit;
          } else {
            const next = combo[i + 1];
            const hit = inspectDbScriptFile(p, next?.value, Boolean(next?.unresolved || next?.hasUnquotedGlob), ctx);
            if (hit) return hit;
            if (next) i += 1;
          }
          continue;
        }

        const isSqlExecLongPrefix =
          matchLongOpt(v, '--command', 4) !== null
          || matchLongOpt(v, '--execute', 4) !== null
          || matchLongOpt(v, '--eval', 4) !== null
          || matchLongOpt(v, '--query', 4) !== null;
        if (DB_SQL_OR_EXEC_VALUE_FLAGS.has(flagName) || isSqlExecLongPrefix) {
          if (eq > 0) {
            if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
            const incHit = inspectInlineSqlForIncludes(p, v.slice(eq + 1), false, ctx);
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

        if (DB_NON_SQL_VALUE_FLAGS.has(flagName)) {
          if (eq < 0 && i + 1 < combo.length) {
            i += 1;
          }
          continue;
        }

        // Short-flag cluster scanning (e.g. `psql -Xf drop.sql`, `mysql -Be "source x.sql"`),
        // skipping SQLite/DuckDB which use single-dash multi-letter option names (`-batch`, `-csv`).
        if (!isSqliteLike && !v.startsWith('--') && v.length > 2) {
          for (let pos = 1; pos < v.length; pos += 1) {
            const ch = v[pos]!;
            const rem = v.slice(pos + 1);
            if (ch === 'f' || (ch === 'i' && p === 'sqlcmd')) {
              if (rem.length > 0) {
                const hit = inspectDbScriptFile(p, rem, item.unresolved, ctx);
                if (hit) return hit;
              } else {
                const next = combo[i + 1];
                const hit = inspectDbScriptFile(p, next?.value, Boolean(next?.unresolved || next?.hasUnquotedGlob), ctx);
                if (hit) return hit;
                if (next) i += 1;
              }
              break;
            }
            if (ch === 'c' || ch === 'e' || ch === 'q' || ch === 'Q') {
              if (rem.length > 0) {
                if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
                const incHit = inspectInlineSqlForIncludes(p, rem, false, ctx);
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
              break;
            }
            if (DB_NON_SQL_SHORT_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && i + 1 < combo.length) i += 1;
              break;
            }
            if (!DB_SAFE_BOOL_SHORT_CHARS.has(ch)) {
              if (rem.length === 0) prevFlagCouldTakeValue = true;
              break;
            }
          }
          continue;
        }

        if (item.unresolved) {
          return `unrecoverable or dynamic database statement via "${p}"`;
        }
        if (eq < 0 && !DB_SAFE_BOOL_LONG_FLAGS.has(flagName)) {
          if (v.startsWith('--') || v.length === 2) {
            const shortChar = v.length === 2 ? v[1]! : '';
            if (v.startsWith('--') || !DB_SAFE_BOOL_SHORT_CHARS.has(shortChar)) {
              prevFlagCouldTakeValue = true;
            }
          }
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
