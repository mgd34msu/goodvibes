/**
 * Shared database CLI option-flag specifications and meta-command / include patterns
 * used by both `product-reach-cli-exec-rules.ts` and `destructive-unrecoverable.ts`.
 */

export const SQLITE_SAFE_DISPLAY_DOT_CMDS: ReadonlySet<string> = new Set([
  '.tables', '.schema', '.headers', '.mode', '.width', '.nullvalue', '.separator',
  '.databases', '.indexes', '.show', '.version', '.help', '.quit', '.q', '.exit',
]);

export const SQLITE_FILEIO_FUNC_RE =
  /(?:^|[\s,(;=+\-*/|&~<>!])(?:"(?:readfile|writefile|edit|load_extension)"|\[(?:readfile|writefile|edit|load_extension)\]|`(?:readfile|writefile|edit|load_extension)`|(?:readfile|writefile|edit|load_extension)\b)\s*\(/i;
export const SQLITE_FILE_STMT_RE =
  /(?:^|[\r\n;])\s*(?:vacuum\b(?:\s+\S+)?\s+into\b|attach\b)|\b(?:vacuum\s+into\b|attach\s+database\b)/i;
export const DUCKDB_FILE_EXT_RE =
  /\bcopy\b[\s\S]*\b(?:to|from)\b|(?:^|[\r\n;])\s*(?:(?:force\s+)?install|load)\s+\S|(?:^|[\s,(;=+\-*/|&~<>!])(?:"(?:read_(?:text|blob|csv(?:_auto)?|json(?:_auto)?|ndjson(?:_auto|_objects)?|parquet|xlsx)|(?:parquet|csv|json|sqlite|postgres)_scan)"|\[(?:read_(?:text|blob|csv(?:_auto)?|json(?:_auto)?|ndjson(?:_auto|_objects)?|parquet|xlsx)|(?:parquet|csv|json|sqlite|postgres)_scan)\]|`(?:read_(?:text|blob|csv(?:_auto)?|json(?:_auto)?|ndjson(?:_auto|_objects)?|parquet|xlsx)|(?:parquet|csv|json|sqlite|postgres)_scan)`|(?:read_(?:text|blob|csv(?:_auto)?|json(?:_auto)?|ndjson(?:_auto|_objects)?|parquet|xlsx)|(?:parquet|csv|json|sqlite|postgres)_scan)\b)\s*\(/i;
export const SQLITE_READ_DOT_RE = /(?:^|[\r\n])\s*\.rea(?:d)?(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi;
export const SQLITE_ANY_DOT_CMD_RE = /(?:^|[\r\n])\s*(\.[a-z][a-z0-9_-]*)/gi;

export const PSQL_DIRECT_EXEC_RE =
  /\\(?:!|o(?:ut)?\b|w(?:rite)?\b|g(?:x)?(?:\s*\(|\s*\||\s+\S)|gexec\b|copy\b|cd\b|setenv\b|s\b|e(?:dit|f|v)?\b|lo_import\b|lo_export\b)|\\[a-zA-Z?!][^\r\n]*`[^`\r\n]*`/i;
export const PSQL_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)(?:\s+([^\r\n;]+)|(?=$|[\r\n;]))/gi;

export const MYSQL_DIRECT_EXEC_RE = /(?:\\!|(?:^|[\r\n;])\s*(?:system\b|tee\b|pager\b))/i;
export const MYSQL_SHORT_EXEC_RE = /\\[PT](?=\s|$|\b)/;
export const MYSQL_INCLUDE_RE = /(?:(?:^|[\r\n;])\s*source\s+|\\\.\s*)([^\r\n;]+)/gi;

export const DB_NESTED_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)\s+|(?:^|[\s;])(?:\.rea(?:d)?\s+|source\s+)|\\\.\s*\S/i;
export const SQL_SCRIPT_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)\s+|(?:^|[\s;])(?:\.rea(?:d)?\s+|source\s+)|\\\.\s*\S|\bload\s*\(/i;

export function mysqlTextHasDirectExec(text: string): boolean {
  return MYSQL_DIRECT_EXEC_RE.test(text) || MYSQL_SHORT_EXEC_RE.test(text);
}

export function sqliteTextHasDirectExecOrUnsafeDot(text: string, isDuckDb = false): boolean {
  const commentStripped = text
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    .replace(/--[^\r\n]*/g, ' ');
  if (
    SQLITE_FILEIO_FUNC_RE.test(text)
    || SQLITE_FILEIO_FUNC_RE.test(commentStripped)
    || SQLITE_FILE_STMT_RE.test(text)
    || SQLITE_FILE_STMT_RE.test(commentStripped)
  ) {
    return true;
  }
  if (isDuckDb && (DUCKDB_FILE_EXT_RE.test(text) || DUCKDB_FILE_EXT_RE.test(commentStripped))) {
    return true;
  }
  for (const m of text.matchAll(SQLITE_ANY_DOT_CMD_RE)) {
    const cmd = m[1]!.toLowerCase();
    if (cmd === '.rea' || cmd === '.read') continue;
    if (!SQLITE_SAFE_DISPLAY_DOT_CMDS.has(cmd)) return true;
  }
  return false;
}

const SQLITE_SAFE_BOOL_NAMES = [
  'append', 'ascii', 'bail', 'batch', 'box', 'column', 'csv', 'deserialize', 'echo',
  'header', 'noheader', 'help', 'html', 'ifexists', 'interactive', 'json', 'line', 'list',
  'markdown', 'memtrace', 'nofollow', 'noinit', 'no-rowid-in-view', 'pcachetrace', 'quote',
  'readonly', 'safe', 'stats', 'table', 'tabs', 'unsafe-testing', 'version', 'vfstrace', 'zip',
] as const;

export const SQLITE_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  ...SQLITE_SAFE_BOOL_NAMES.map((n) => `-${n}`),
  ...SQLITE_SAFE_BOOL_NAMES.map((n) => `--${n}`),
]);

const SQLITE_ONE_ARG_VALUE_NAMES = [
  'separator', 'nullvalue', 'newline', 'vfs', 'nonce', 'mmap', 'maxsize', 'pagesize',
  'escape', 'screenwidth', 'storage-version',
] as const;

export const SQLITE_ONE_ARG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...SQLITE_ONE_ARG_VALUE_NAMES.map((n) => `-${n}`),
  ...SQLITE_ONE_ARG_VALUE_NAMES.map((n) => `--${n}`),
]);

export const SQLITE_TWO_ARG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-lookaside', '--lookaside', '-pagecache', '--pagecache',
]);

export const PSQL_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-d', '--dbname', '-h', '--host', '-p', '--port', '-U', '--username',
  '-v', '--variable', '--set', '-F', '--field-separator', '-P', '--pset',
  '-R', '--record-separator', '-T', '--table-attr', '-o', '--output', '-L', '--log-file',
]);

export const PSQL_NON_SQL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'd', 'h', 'p', 'U', 'v', 'F', 'P', 'R', 'T', 'o', 'L',
]);

export const PSQL_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'A', 'b', 'e', 'E', 'H', 'l', 'n', 'q', 's', 'S', 't', 'V', 'w', 'W', 'x', 'X', 'z', '0', '1', '?',
]);

export const PSQL_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--echo-all', '--echo-errors', '--echo-queries', '--echo-hidden', '--no-align', '--csv',
  '--html', '--list', '--no-readline', '--quiet', '--single-step', '--single-line',
  '--tuples-only', '--version', '--no-password', '--password', '--expanded', '--no-psqlrc',
  '--field-separator-zero', '--record-separator-zero', '--single-transaction', '--help',
]);

export const MYSQL_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-P', '--port', '-u', '--user', '-D', '--database', '-S', '--socket',
  '--defaults-file', '--defaults-extra-file', '--defaults-group-suffix',
  '--ssl-mode', '--ssl-ca', '--ssl-cert', '--ssl-key', '--protocol',
  '--default-character-set', '--delimiter',
]);

export const MYSQL_NON_SQL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'h', 'P', 'u', 'D', 'S',
]);

export const MYSQL_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'A', 'b', 'B', 'c', 'C', 'E', 'f', 'G', 'H', 'i', 'L', 'n', 'N', 'o', 'p', 'q', 'r', 's', 't', 'U', 'v', 'V', 'w', 'X',
]);

export const MYSQL_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--batch', '--raw', '--silent', '--skip-column-names', '--column-names', '--table',
  '--vertical', '--html', '--xml', '--compress', '--force', '--auto-rehash',
  '--skip-auto-rehash', '--no-auto-rehash', '--no-defaults', '--skip-pager',
  '--disable-pager', '--version', '--help', '--verbose', '--quick', '--unbuffered',
  '--line-numbers', '--skip-line-numbers', '--named-commands', '--skip-named-commands',
  '--password',
]);

export const GENERIC_DB_NON_SQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-p', '--port', '-U', '--username', '-u', '--user', '-d', '--dbname',
  '-D', '--database', '-P', '--password', '--pset', '-S', '--socket', '-F', '--field-separator',
  '--format', '-t', '--timeout', '--url', '--uri', '-n', '-a', '-s', '--separator',
  '-o', '--output', '-L', '--log-file', '-v', '--variable', '--set',
  '-R', '--record-separator', '-T', '--table-attr', '--defaults-file', '--defaults-extra-file',
  '--ssl-mode', '--ssl-ca', '--ssl-cert', '--ssl-key', '--protocol', '--default-character-set',
  '-separator', '-nullvalue', '-newline', '-vfs', '-nonce', '-mmap', '-maxsize', '-pagesize',
]);

export const GENERIC_DB_NON_SQL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'h', 'p', 'U', 'u', 'd', 'D', 'P', 'S', 'F', 't', 'o', 'L', 'v', 'R', 'T', 's',
]);

export const GENERIC_DB_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'A', 'b', 'B', 'E', 'g', 'G', 'H', 'l', 'n', 'N', 'q', 'r', 'V', 'w', 'W', 'x', 'X', 'z', '1',
]);

export const GENERIC_DB_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  ...PSQL_SAFE_BOOL_LONG_FLAGS,
  ...MYSQL_SAFE_BOOL_LONG_FLAGS,
  ...SQLITE_SAFE_BOOL_FLAGS,
]);

export const REDIS_CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '-p', '-s', '-a', '--pass', '--user', '-u', '--uri', '-n', '-r', '-i', '-d', '-D',
  '-X', '--rdb', '--pipe-timeout', '--cacert', '--cacertdir', '--cert', '--key', '--sni',
  '--pattern', '--memkeys-samples', '--cluster', '--count', '--scan-count',
  '--tls-ciphers', '--tls-ciphersuites', '--show-pushes', '--intrinsic-latency',
]);

export const REDIS_CLI_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-c', '-x', '-e', '-v', '-2', '-3', '--resp3', '--quoted-input',
  '--raw', '--no-raw', '--csv', '--json', '--quoted-json', '--stat', '--latency',
  '--latency-history', '--latency-dist', '--lru-test', '--slave', '--replica', '--scan',
  '--bigkeys', '--memkeys', '--hotkeys', '--tls', '--insecure', '--askpass',
  '--no-auth-warning', '--verbose', '--help', '--version',
]);

export function getDbClientNonSqlValueFlags(client: string): ReadonlySet<string> {
  if (client === 'sqlite3' || client === 'duckdb') return SQLITE_ONE_ARG_VALUE_FLAGS;
  if (client === 'psql') return PSQL_NON_SQL_VALUE_FLAGS;
  if (client === 'mysql' || client === 'mariadb') return MYSQL_NON_SQL_VALUE_FLAGS;
  return GENERIC_DB_NON_SQL_VALUE_FLAGS;
}

export function getDbClientNonSqlShortValueChars(client: string): ReadonlySet<string> {
  if (client === 'psql') return PSQL_NON_SQL_SHORT_VALUE_CHARS;
  if (client === 'mysql' || client === 'mariadb') return MYSQL_NON_SQL_SHORT_VALUE_CHARS;
  return GENERIC_DB_NON_SQL_SHORT_VALUE_CHARS;
}

export function getDbClientSafeBoolShortChars(client: string): ReadonlySet<string> {
  if (client === 'psql') return PSQL_SAFE_BOOL_SHORT_CHARS;
  if (client === 'mysql' || client === 'mariadb') return MYSQL_SAFE_BOOL_SHORT_CHARS;
  return GENERIC_DB_SAFE_BOOL_SHORT_CHARS;
}

export function isDbClientSafeBoolFlag(client: string, flagName: string): boolean {
  if (client === 'sqlite3' || client === 'duckdb') {
    return SQLITE_SAFE_BOOL_FLAGS.has(flagName);
  }
  if (client === 'psql') {
    if (flagName.startsWith('--')) return PSQL_SAFE_BOOL_LONG_FLAGS.has(flagName);
    return flagName.length === 2 && PSQL_SAFE_BOOL_SHORT_CHARS.has(flagName[1]!);
  }
  if (client === 'mysql' || client === 'mariadb') {
    if (flagName.startsWith('--')) return MYSQL_SAFE_BOOL_LONG_FLAGS.has(flagName);
    return flagName.length === 2 && MYSQL_SAFE_BOOL_SHORT_CHARS.has(flagName[1]!);
  }
  if (flagName.startsWith('--')) return GENERIC_DB_SAFE_BOOL_LONG_FLAGS.has(flagName);
  return flagName.length === 2 && GENERIC_DB_SAFE_BOOL_SHORT_CHARS.has(flagName[1]!);
}
