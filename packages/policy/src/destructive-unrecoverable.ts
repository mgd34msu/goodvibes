export interface ExpandedArgTokenLike {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
}

export const UNRECOVERABLE_DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'duckdb',
]);

const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:table|database|schema|collection|index|view)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;

const CONTAINER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-c', '-H', '-l',
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--transient-store', '--url', '--volumepath',
]);

const DB_SQL_OR_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--command', '-e', '--execute', '--eval', '-q', '--query', '-Q',
  '-f', '--file', '-i', '--input-file', '-cmd', '-init',
]);

const DB_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-p', '--port', '-U', '--username', '-u', '--user', '-d', '--dbname',
  '--database', '-P', '--password', '-S', '--socket', '-F', '--field-separator',
  '--format', '-t', '--timeout', '--url', '--uri', '-n', '-a', '-s', '--separator',
  '-o', '--output', '-L', '--log-file', '-v', '--variable', '--set',
]);

export function checkContainerUnrecoverableArgs(p: string, args: readonly string[]): string | undefined {
  let ci = 0;
  while (ci < args.length && args[ci]!.startsWith('-')) {
    const opt = args[ci]!;
    if (opt === '--') { ci += 1; break; }
    if (opt.startsWith('--')) {
      ci += !opt.includes('=') && CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
    } else {
      ci += CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
    }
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

/**
 * Inspect expanded argument candidates for database CLI clients (`sqlite3`, `psql`, `mysql`,
 * `mariadb`, `redis-cli`, `duckdb`, `mongosh`, `clickhouse-client`, etc.).
 * Detects destructive DDL/flush statements across shell-expanded variables AND fails closed
 * when expansion is truncated or a SQL/command operand is unresolved dynamic (while preserving
 * benign literal queries and dynamic connection flags such as `psql -h "$PGHOST" -c "SELECT 1;"`).
 */
export function checkDbClientUnrecoverableExpanded(
  p: string,
  expanded: { readonly combos: readonly (readonly ExpandedArgTokenLike[])[]; readonly truncated: boolean },
): string | undefined {
  if (expanded.truncated) {
    return `unrecoverable or dynamic database statement via "${p}"`;
  }
  for (const combo of expanded.combos) {
    const joined = combo.map((it) => it.value).join(' ');
    if (UNRECOVERABLE_DB_RE.test(joined)) {
      return `unrecoverable database destruction via "${p}"`;
    }
    let afterDash = false;
    let positionalIndex = 0;
    for (let i = 0; i < combo.length; i += 1) {
      const item = combo[i]!;
      const v = item.value;
      if (!afterDash && v === '--') {
        afterDash = true;
        continue;
      }
      if (!afterDash && v.startsWith('-') && v !== '-') {
        const eq = v.indexOf('=');
        const flagName = eq > 0 ? v.slice(0, eq) : v;
        if (DB_SQL_OR_EXEC_VALUE_FLAGS.has(flagName)) {
          if (eq > 0) {
            if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
          } else {
            const next = combo[i + 1];
            if (next) {
              if (next.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
              i += 1;
            }
          }
          continue;
        }
        // Attached short SQL flags like `-c"$Q"`, `-e"$Q"`, `-q"$Q"`, `-Q"$Q"`, `-f"$FILE"`
        if (!v.startsWith('--') && v.length > 2 && DB_SQL_OR_EXEC_VALUE_FLAGS.has(v.slice(0, 2))) {
          if (item.unresolved) return `unrecoverable or dynamic database statement via "${p}"`;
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
      positionalIndex += 1;
    }
  }
  return undefined;
}
