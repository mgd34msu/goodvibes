import { homedir } from 'node:os';
import { readTextFileBounded } from './command-expansion.ts';
import { normalizeCandidatePath } from './product-reach.ts';
import { type SameCommandWriteState, wasPathWrittenInCommand } from './product-reach-paths.ts';
import { canDynamicWordBeFlag } from './shell-ast/option-flag-specs.ts';

export interface ExpandedArgTokenLike {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
}

export interface DbUnrecoverableInspectContext {
  readonly cwd?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly writeState?: SameCommandWriteState | undefined;
  readonly cwdOpaque?: boolean | undefined;
}

export const UNRECOVERABLE_DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'duckdb',
]);

const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:table|database|schema|collection|index|view)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;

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
  '-f', '--file', '-i', '--input-file', '-init',
]);

const DB_SQL_OR_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--command', '-e', '--execute', '--eval', '-q', '--query', '-Q',
  ...DB_SCRIPT_FILE_FLAGS, '-cmd',
]);

const DB_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-p', '--port', '-U', '--username', '-u', '--user', '-d', '--dbname',
  '--database', '-P', '--password', '-S', '--socket', '-F', '--field-separator',
  '--format', '-t', '--timeout', '--url', '--uri', '-n', '-a', '-s', '--separator',
  '-o', '--output', '-L', '--log-file', '-v', '--variable', '--set',
]);

const REDIS_CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '-p', '-s', '-a', '--pass', '--user', '-u', '-n', '-r', '-i', '-d', '-D', '-3',
  '--cacert', '--cacertdir', '--cert', '--key', '--sni', '--pattern', '--bigkeys',
  '--memkeys-samples', '--hotkeys', '--ldb-sync-mode', '--cluster',
]);

const SQL_SCRIPT_INCLUDE_RE = /(?:^|[\r\n])\s*(?:\\i[r]?\s+|\.read\s+|source\s+)/i;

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

export function checkContainerUnrecoverableArgs(p: string, args: readonly string[]): string | undefined {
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
  if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
    return `unrecoverable container volume loss via "${p} volume ${action}"`;
  }
  if (
    sub === 'system'
    && action === 'prune'
    && rest.some((w) => w === '--volumes' || (w.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(w)))
  ) {
    return `unrecoverable container volume prune via "${p} system prune --volumes"`;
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
  if (p === 'mysql' || p === 'mariadb') {
    for (const m of sqlText.matchAll(/(?:^|[\r\n;])\s*source\s+([^\r\n;]+)/gi)) {
      const target = m[1]?.trim();
      const hit = inspectDbScriptFile(p, target, unresolved, ctx);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Inspect expanded argument candidates for database CLI clients (`sqlite3`, `psql`, `mysql`,
 * `mariadb`, `redis-cli`, `duckdb`, `mongosh`, `clickhouse-client`, etc.).
 * Detects destructive DDL/flush statements across shell-expanded variables AND SQL comments,
 * inspects local SQL script files (`-f`/`--file`/`-i`/`--input-file`/`-init`/`.read`),
 * flags Redis Lua eval (`EVAL`/`EVALSHA`/`FCALL`/`SCRIPT LOAD`/`--eval`), and fails closed
 * when expansion is truncated or a SQL/command operand is unresolved dynamic (while preserving
 * benign literal queries and dynamic connection flags such as `psql -h "$PGHOST" -c "SELECT 1;"`).
 */
export function checkDbClientUnrecoverableExpanded(
  p: string,
  expanded: { readonly combos: readonly (readonly ExpandedArgTokenLike[])[]; readonly truncated: boolean },
  ctx?: DbUnrecoverableInspectContext,
): string | undefined {
  if (expanded.truncated) {
    return `unrecoverable or dynamic database statement via "${p}"`;
  }
  for (const combo of expanded.combos) {
    const joined = combo.map((it) => it.value).join(' ');
    const normalizedJoined = combo.map((it) => normalizeDbArgTokenForUnrecoverableCheck(it.value)).join(' ');
    if (UNRECOVERABLE_DB_RE.test(joined) || UNRECOVERABLE_DB_RE.test(normalizedJoined)) {
      return `unrecoverable database destruction via "${p}"`;
    }
    let afterDash = false;
    let positionalIndex = 0;
    const positionals: string[] = [];
    for (let i = 0; i < combo.length; i += 1) {
      const item = combo[i]!;
      const v = item.value;
      if (!afterDash && v === '--') {
        afterDash = true;
        continue;
      }
      if (!afterDash && canDynamicWordBeFlag(v, item.built && item.unresolved)) {
        return `unrecoverable or dynamic database option via "${p}"`;
      }
      if (!afterDash && v.startsWith('-') && v !== '-') {
        const eq = v.indexOf('=');
        const flagName = eq > 0 ? v.slice(0, eq) : v;
        if (p === 'redis-cli') {
          if (flagName === '--eval') {
            return 'unrecoverable or opaque Redis Lua evaluation via "redis-cli --eval"';
          }
          if (REDIS_CLI_VALUE_FLAGS.has(flagName)) {
            if (eq < 0 && i + 1 < combo.length) i += 1;
            continue;
          }
          if (item.unresolved) {
            return 'unrecoverable or dynamic database statement via "redis-cli"';
          }
          continue;
        }
        if (DB_SCRIPT_FILE_FLAGS.has(flagName)) {
          if (eq > 0) {
            const hit = inspectDbScriptFile(p, v.slice(eq + 1), item.unresolved, ctx);
            if (hit) return hit;
          } else {
            const next = combo[i + 1];
            const hit = inspectDbScriptFile(p, next?.value, Boolean(next?.unresolved), ctx);
            if (hit) return hit;
            if (next) i += 1;
          }
          continue;
        }
        // Attached short script file flags like `-fdrop.sql` or `-idrop.sql`
        if (!v.startsWith('--') && v.length > 2 && DB_SCRIPT_FILE_FLAGS.has(v.slice(0, 2))) {
          const hit = inspectDbScriptFile(p, v.slice(2), item.unresolved, ctx);
          if (hit) return hit;
          continue;
        }
        if (DB_SQL_OR_EXEC_VALUE_FLAGS.has(flagName)) {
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
        // Attached short SQL flags like `-c"$Q"`, `-e"$Q"`, `-q"$Q"`, `-Q"$Q"`
        if (!v.startsWith('--') && v.length > 2 && DB_SQL_OR_EXEC_VALUE_FLAGS.has(v.slice(0, 2))) {
          if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
          const incHit = inspectInlineSqlForIncludes(p, v.slice(2), false, ctx);
          if (incHit) return incHit;
          continue;
        }
        if (DB_NON_SQL_VALUE_FLAGS.has(flagName)) {
          if (eq < 0 && i + 1 < combo.length) {
            i += 1;
          }
          continue;
        }
        if (item.unresolved) {
          return `unrecoverable or dynamic database statement via "${p}"`;
        }
        continue;
      }
      if (item.unresolved) {
        if (
          p === 'redis-cli'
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
    if (p === 'redis-cli' && positionals.length > 0) {
      const cmd0 = positionals[0]!.toUpperCase();
      const cmd1 = (positionals[1] ?? '').toUpperCase();
      if (
        cmd0 === 'EVAL'
        || cmd0 === 'EVALSHA'
        || cmd0 === 'FCALL'
        || (cmd0 === 'SCRIPT' && cmd1 === 'LOAD')
        || (cmd0 === 'FUNCTION' && cmd1 === 'LOAD')
      ) {
        return `unrecoverable or opaque Redis Lua/script command "${cmd0}" via "redis-cli"`;
      }
    }
  }
  return undefined;
}
