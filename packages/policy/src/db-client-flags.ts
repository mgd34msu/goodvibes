/**
 * Shared database CLI option-flag specifications and meta-command / include patterns
 * used by both `product-reach-cli-exec-rules.ts` and `destructive-unrecoverable.ts`.
 */

import { remembered } from './shell-ast/judgment-cache.ts';

export const SQLITE_SAFE_DISPLAY_DOT_CMDS: ReadonlySet<string> = new Set([
  '.tables', '.schema', '.headers', '.mode', '.width', '.nullvalue', '.separator',
  '.databases', '.indexes', '.show', '.version', '.help', '.quit', '.q', '.exit',
]);

export const SQLITE_FILEIO_FUNC_RE =
  /(?:^|[\s,(;=+\-*/|&~<>!.])(?:"(?:readfile|writefile|edit|load_extension)"|\[(?:readfile|writefile|edit|load_extension)\]|`(?:readfile|writefile|edit|load_extension)`|(?:readfile|writefile|edit|load_extension)\b)\s*\(/i;
export const SQLITE_FILE_STMT_RE =
  /(?:^|[\r\n;])[^\S\r\n]*(?:vacuum\b(?:\s+\S+)?\s+into\b|attach\b)|\b(?:vacuum\s+into\b|attach\s+database\b)/i;
const DUCKDB_FUNC_NAME =
  '(?:read_(?:text|blob|csv(?:_auto)?|json(?:_auto|_objects(?:_auto)?)?|ndjson(?:_auto|_objects)?|parquet|xlsx|avro)|(?:parquet|csv|json|sqlite|postgres|mysql|iceberg|delta)_(?:scan|attach|metadata|schema|file_metadata|kv_metadata|snapshots)|glob|sniff_csv|duckdb_secrets|st_read)';
export const DUCKDB_FILE_EXT_RE = new RegExp(
  `\\bcopy\\b[\\s\\S]*\\b(?:to|from)\\b`
  + `|(?:^|[\\r\\n;])[^\\S\\r\\n]*(?:(?:force\\s+)?install|load)\\s+\\S`
  + `|\\b(?:export|import)\\s+database\\b`
  + `|\\bcreate\\s+(?:or\\s+replace\\s+)?(?:(?:persistent|temporary|temp)\\s+)?secret\\b`
  + `|\\b(?:from|join)\\s+(?:'[^']*'|"[^"]*")`
  + `|(?:^|[\\s,(;=+\\-*/|&~<>!.])(?:"${DUCKDB_FUNC_NAME}"|\\[${DUCKDB_FUNC_NAME}\\]|\`${DUCKDB_FUNC_NAME}\`|${DUCKDB_FUNC_NAME}\\b)\\s*\\(`,
  'i',
);
export const SQLITE_READ_DOT_RE = /(?:^|[\r\n])[^\S\r\n]*\.rea(?:d)?(?:\s+([^\r\n]+)|(?=$|[\r\n]))/gi;
export const SQLITE_ANY_DOT_CMD_RE = /(?:^|[\r\n])[^\S\r\n]*(\.[a-z][a-z0-9_-]*)/gi;

export const PSQL_DIRECT_EXEC_RE =
  /\\(?:!|o(?:ut)?\b|w(?:rite)?\b|g(?:x)?(?:\s*\(|\s*\||\s+\S)|gexec\b|copy\b|cd\b|setenv\b|s\b|e(?:dit|f|v)?\b|lo_import\b|lo_export\b)|\\[a-zA-Z?!][^\r\n]*`[^`\r\n]*`/i;
const PSQL_SQL_FILE_FUNC_NAME =
  '(?:pg_read_(?:file|binary_file)|pg_ls_(?:dir|logdir|waldir|tmpdir|archive_statusdir)|pg_stat_file|pg_file_(?:write|rename|unlink)|lo_(?:import|export))';
export const PSQL_SQL_EXEC_OR_FILE_RE = new RegExp(
  `\\bcopy\\b[\\s\\S]*\\b(?:to|from)\\s+(?:program\\b|(?:e|u&)?'|\\$)`
  + `|(?:^|[\\s,(;=+\\-*/|&~<>!.])(?:"${PSQL_SQL_FILE_FUNC_NAME}"|${PSQL_SQL_FILE_FUNC_NAME}\\b)\\s*\\(`,
  'i',
);
export const PSQL_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)(?:\s+([^\r\n;]+)|(?=$|[\r\n;]))/gi;

export const MYSQL_DIRECT_EXEC_RE = /(?:\\!|(?:^|[\r\n;]|\\[gGc])[^\S\r\n]*(?:system\b|tee\b|pager\b))/i;
export const MYSQL_SHORT_EXEC_RE = /\\[PT]/;
export const MYSQL_FILE_IO_RE =
  /\bload\s+(?:data|xml)\b[\s\S]*\binfile\b|\binto\s+(?:outfile|dumpfile)\b|(?:^|[\s,(;=+\-*/|&~<>!.])(?:`load_file`|"load_file"|load_file\b)\s*\(/i;
export const MYSQL_INCLUDE_RE = /(?:(?:^|[\r\n;]|\\[gGc])[^\S\r\n]*source\s+|\\\.\s*)([^\r\n;]+)/gi;

export const DB_NESTED_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)\s+|(?:^|[\s;]|\\[gGc])(?:\.rea(?:d)?\s+|source\s+)|\\\.\s*\S/i;
export const SQL_SCRIPT_INCLUDE_RE =
  /\\(?:include(?:_relative)?|i[r]?)\s+|(?:^|[\s;]|\\[gGc])(?:\.rea(?:d)?\s+|source\s+)|\\\.\s*\S|\bload\s*\(/i;

interface SqlStripOptions {
  readonly nested: boolean;
  readonly unwrapMysqlConditional: boolean;
  readonly stripHashComments: boolean;
  readonly backslashEscapeQuotes: boolean;
  readonly backtickIdentifiers?: boolean;
  readonly bracketIdentifiers?: boolean;
  readonly stripQuotedContents?: boolean;
}

function isDollarQuoteStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x80 || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isDollarQuoteCont(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    code >= 0x80
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x5f
  );
}

function matchDollarQuoteTag(sql: string, start: number): string | undefined {
  if (sql[start] !== '$') return undefined;
  const n = sql.length;
  let j = start + 1;
  if (j < n && sql[j] === '$') return '$$';
  if (j >= n || !isDollarQuoteStart(sql[j]!)) return undefined;
  j += 1;
  while (j < n && isDollarQuoteCont(sql[j]!)) j += 1;
  if (j < n && sql[j] === '$') return sql.slice(start, j + 1);
  return undefined;
}

/** What stands within quotes and can neither end them nor escape anything. */
const WITHIN_SINGLE_RE = /[^'\\]+/y;
const WITHIN_DOUBLE_RE = /[^"\\]+/y;
const WITHIN_BACKTICKS_RE = /[^`]+/y;
const WITHIN_BRACKETS_RE = /[^\]]+/y;
/** What begins neither quotes nor a comment, unless it is an `E` right before a quote. */
const OUTSIDE_RE = /[^'"`[$#/*-]+/y;

function scanSqlWithOptions(sql: string, opts: SqlStripOptions): string {
  const n = sql.length;
  const out: string[] = [];
  let i = 0;
  let openMysqlCond = 0;
  /** Where that ends which begins with the character at `i`. A long text would take far longer one by one. */
  const endOf = (rest: RegExp): number => {
    rest.lastIndex = i + 1;
    return rest.test(sql) ? rest.lastIndex : i + 1;
  };
  const goWithin = (rest: RegExp): void => {
    const end = endOf(rest);
    if (!opts.stripQuotedContents) out.push(sql.slice(i, end));
    i = end;
  };

  while (i < n) {
    const ch = sql[i]!;

    // PostgreSQL escape string `E'...'` / `e'...'` (uses backslash escapes even in nested/standard mode).
    if (
      opts.nested
      && (ch === 'E' || ch === 'e')
      && i + 1 < n
      && sql[i + 1] === "'"
      && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))
    ) {
      out.push(ch, "'");
      i += 2;
      while (i < n) {
        const sc = sql[i]!;
        if (sc === '\\' && i + 1 < n) {
          if (!opts.stripQuotedContents) out.push(sc, sql[i + 1]!);
          i += 2;
          continue;
        }
        if (sc === "'") {
          i += 1;
          if (i < n && sql[i] === "'") {
            if (!opts.stripQuotedContents) out.push("''");
            i += 1;
            continue;
          }
          out.push("'");
          break;
        }
        goWithin(WITHIN_SINGLE_RE);
      }
      continue;
    }

    // Single-quoted SQL string literal `'...'`.
    if (ch === "'") {
      out.push("'");
      i += 1;
      while (i < n) {
        const sc = sql[i]!;
        if (opts.backslashEscapeQuotes && sc === '\\' && i + 1 < n) {
          if (!opts.stripQuotedContents) out.push(sc, sql[i + 1]!);
          i += 2;
          continue;
        }
        if (sc === "'") {
          i += 1;
          if (i < n && sql[i] === "'") {
            if (!opts.stripQuotedContents) out.push("''");
            i += 1;
            continue;
          }
          out.push("'");
          break;
        }
        goWithin(WITHIN_SINGLE_RE);
      }
      continue;
    }

    // Double-quoted SQL identifier/string `"..."`.
    if (ch === '"') {
      out.push('"');
      i += 1;
      while (i < n) {
        const sc = sql[i]!;
        if (opts.backslashEscapeQuotes && sc === '\\' && i + 1 < n) {
          if (!opts.stripQuotedContents) out.push(sc, sql[i + 1]!);
          i += 2;
          continue;
        }
        if (sc === '"') {
          i += 1;
          if (i < n && sql[i] === '"') {
            if (!opts.stripQuotedContents) out.push('""');
            i += 1;
            continue;
          }
          out.push('"');
          break;
        }
        goWithin(WITHIN_DOUBLE_RE);
      }
      continue;
    }

    // Backtick-quoted SQL identifier `` `...` `` (MySQL / MariaDB / SQLite; escaped with `` `` ``).
    if (opts.backtickIdentifiers && ch === '`') {
      out.push('`');
      i += 1;
      while (i < n) {
        const sc = sql[i]!;
        if (sc === '`') {
          i += 1;
          if (i < n && sql[i] === '`') {
            if (!opts.stripQuotedContents) out.push('``');
            i += 1;
            continue;
          }
          out.push('`');
          break;
        }
        goWithin(WITHIN_BACKTICKS_RE);
      }
      continue;
    }

    // Bracket-quoted SQL identifier `[...]` (SQLite / SQL Server; escaped with `]]`).
    if (opts.bracketIdentifiers && ch === '[') {
      out.push('[');
      i += 1;
      while (i < n) {
        const sc = sql[i]!;
        if (sc === ']') {
          i += 1;
          if (i < n && sql[i] === ']') {
            if (!opts.stripQuotedContents) out.push(']]');
            i += 1;
            continue;
          }
          out.push(']');
          break;
        }
        goWithin(WITHIN_BRACKETS_RE);
      }
      continue;
    }

    // PostgreSQL / DuckDB dollar-quoted string literal `$tag$...$tag$`.
    if (opts.nested && ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx >= 0) {
          out.push(opts.stripQuotedContents ? `${tag}${tag}` : sql.slice(i, closeIdx + tag.length));
          i = closeIdx + tag.length;
        } else {
          out.push(opts.stripQuotedContents ? tag : sql.slice(i));
          i = n;
        }
        continue;
      }
    }

    // Line comment `-- ...`.
    if (ch === '-' && i + 1 < n && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      out.push(' ');
      continue;
    }

    // MySQL `# ...` line comment.
    if (opts.stripHashComments && ch === '#') {
      i += 1;
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      out.push(' ');
      continue;
    }

    // Block comment `/* ... */` or MySQL conditional comment `/*!\d* ... */` / `/*M!\d* ... */`.
    if (ch === '/' && i + 1 < n && sql[i + 1] === '*') {
      if (opts.unwrapMysqlConditional) {
        let condPos = -1;
        if (i + 2 < n && sql[i + 2] === '!') {
          condPos = i + 3;
        } else if (i + 3 < n && sql[i + 2] === 'M' && sql[i + 3] === '!') {
          condPos = i + 4;
        }
        if (condPos >= 0) {
          while (condPos < n && sql[condPos]! >= '0' && sql[condPos]! <= '9') condPos += 1;
          openMysqlCond += 1;
          out.push(' ');
          i = condPos;
          continue;
        }
      }
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (opts.nested && sql[i] === '/' && i + 1 < n && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && i + 1 < n && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out.push(' ');
      continue;
    }

    // Closing `*/` of an unwrapped MySQL conditional comment.
    if (opts.unwrapMysqlConditional && openMysqlCond > 0 && ch === '*' && i + 1 < n && sql[i + 1] === '/') {
      openMysqlCond -= 1;
      out.push(' ');
      i += 2;
      continue;
    }

    let end = endOf(OUTSIDE_RE);
    if (opts.nested && end > i + 1 && sql[end] === "'" && /[Ee]/.test(sql[end - 1]!)) end -= 1;
    out.push(sql.slice(i, end));
    i = end;
  }

  return out.join('');
}

/**
 * Linear O(N) SQL comment stripper producing BOTH flat-comment (SQLite / MySQL, with
 * `/*!...*/` / `/*M!...* /` conditional unwrap and `#` line comments) and nested-comment
 * (PostgreSQL / DuckDB, with `$tag$...$tag$` dollar-quotes and nested `/* /* * / * /` depth)
 * normalizations while respecting SQL string literals.
 */
export function stripSqlCommentsBothModes(sql: string): {
  readonly flat: string;
  readonly flatBackslash: string;
  readonly nested: string;
} {
  return {
    flat: scanSqlWithOptions(sql, {
      nested: false,
      unwrapMysqlConditional: true,
      stripHashComments: true,
      backslashEscapeQuotes: false,
    }),
    flatBackslash: scanSqlWithOptions(sql, {
      nested: false,
      unwrapMysqlConditional: true,
      stripHashComments: true,
      backslashEscapeQuotes: true,
    }),
    nested: scanSqlWithOptions(sql, {
      nested: true,
      unwrapMysqlConditional: false,
      stripHashComments: false,
      backslashEscapeQuotes: false,
    }),
  };
}

/** Deduplicated SQL variants (raw + flat + flat-backslash + backtick/bracket identifier modes + nested). */
export const stripSqlCommentsVariants = (sql: string): readonly string[] => remembered('SQL without comments', sql, () => variantsOf(sql));

function variantsOf(sql: string): readonly string[] {
  const { flat, flatBackslash, nested } = stripSqlCommentsBothModes(sql);
  const seen = new Set<string>([sql, flat, flatBackslash, nested]);
  const hasBacktick = sql.includes('`');
  const hasBracket = sql.includes('[');
  if (hasBacktick) {
    seen.add(scanSqlWithOptions(sql, {
      nested: false,
      unwrapMysqlConditional: true,
      stripHashComments: true,
      backslashEscapeQuotes: false,
      backtickIdentifiers: true,
    }));
    seen.add(scanSqlWithOptions(sql, {
      nested: false,
      unwrapMysqlConditional: true,
      stripHashComments: true,
      backslashEscapeQuotes: true,
      backtickIdentifiers: true,
    }));
  }
  if (hasBracket) {
    seen.add(scanSqlWithOptions(sql, {
      nested: false,
      unwrapMysqlConditional: true,
      stripHashComments: true,
      backslashEscapeQuotes: false,
      backtickIdentifiers: hasBacktick,
      bracketIdentifiers: true,
    }));
  }
  return [...seen];
}

export function mysqlTextHasDirectExec(text: string): boolean {
  for (const variant of stripSqlCommentsVariants(text)) {
    if (MYSQL_DIRECT_EXEC_RE.test(variant) || MYSQL_FILE_IO_RE.test(variant)) {
      return true;
    }
  }
  // Check unquoted `\P` / `\T` outside SQL string literals under both backslash, non-backslash, and backtick quote rules.
  const hasBacktick = text.includes('`');
  const stripConfigs: readonly SqlStripOptions[] = [
    { nested: false, unwrapMysqlConditional: true, stripHashComments: false, backslashEscapeQuotes: false, stripQuotedContents: true },
    { nested: false, unwrapMysqlConditional: true, stripHashComments: false, backslashEscapeQuotes: true, stripQuotedContents: true },
    ...(hasBacktick
      ? [
          { nested: false, unwrapMysqlConditional: true, stripHashComments: false, backslashEscapeQuotes: false, backtickIdentifiers: true, stripQuotedContents: true },
          { nested: false, unwrapMysqlConditional: true, stripHashComments: false, backslashEscapeQuotes: true, backtickIdentifiers: true, stripQuotedContents: true },
        ]
      : []),
  ];
  return stripConfigs.some((cfg) => MYSQL_SHORT_EXEC_RE.test(scanSqlWithOptions(text, cfg)));
}

export function psqlTextHasDirectExec(text: string): boolean {
  if (PSQL_DIRECT_EXEC_RE.test(text)) return true;
  for (const variant of stripSqlCommentsVariants(text)) {
    if (PSQL_SQL_EXEC_OR_FILE_RE.test(variant)) return true;
  }
  return false;
}

export function sqliteTextHasDirectExecOrUnsafeDot(text: string, isDuckDb = false): boolean {
  for (const variant of stripSqlCommentsVariants(text)) {
    if (SQLITE_FILEIO_FUNC_RE.test(variant) || SQLITE_FILE_STMT_RE.test(variant)) {
      return true;
    }
    if (isDuckDb && DUCKDB_FILE_EXT_RE.test(variant)) {
      return true;
    }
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
  '-R', '--record-separator', '-T', '--table-attr',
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
