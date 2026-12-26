import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  parse as parseGraphQL,
  print as printGraphQL,
  buildASTSchema,
  validate as validateGraphQL,
  type DocumentNode,
  type SelectionSetNode,
} from 'graphql';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import {
  assertWithinWorkspace,
  ContainmentUnavailableError,
  hasOsContainmentBackend,
  LEAVING_BUN_ARGS,
  OUT_OF_MEMORY,
  OWN_BUN_ARGS,
  runContained,
  sessionFolder,
} from '@goodvibes/sandbox';
import { MAX_EXEC_OUTPUT_BYTES, resolveToolContainment, type CoreToolDefinition } from '../index.ts';
import { resolveContainedWorkspaceBinds, resolveWorkspaceRoots } from '../multi-workspace.ts';
import { assertNoUnconsumedSecretRefs } from '../secret-ref-store.ts';
import { PYTHON_PRINTING } from './python-printing.ts';

export * from './python-kernel.ts';

/**
 * Contained stateless REPL supporting `javascript`, `typescript`, `python`, `sql`, and `graphql`,
 * lifted from `main@0793f5bee:platform/tools/repl/**`.
 *
 * All executed runtimes (`javascript`, `typescript`, `python`, `sql`) run inside `runContained`
 * (never host `eval` or `vm`) so OS containment and secret-env scrubbing match `exec`.
 */

export type ReplRuntime = 'javascript' | 'typescript' | 'python' | 'sql' | 'graphql';
export const MAX_REPL_SCRIPT_BYTES = 120_000;
export const MAX_GRAPHQL_TOKENS = 2_048;
export const MAX_GRAPHQL_SCHEMA_TOKENS = 4_096;
const MAX_GRAPHQL_DEPTH = 32;
const MAX_GRAPHQL_SELECTIONS = 256;
const MAX_GRAPHQL_FRAGMENT_SPREADS = 64;
const MAX_GRAPHQL_VALIDATION_ERRORS = 50;
export const REPL_HISTORY_LIMIT = 200;
export const REPL_HISTORY_PAGE = 20;
export const MAX_REPL_SESSIONS = 128;
export const DEFAULT_REPL_TIMEOUT_MS = 120_000;
export const MAX_REPL_HISTORY_EXPRESSION_CHARS = 4_096;
export const MAX_REPL_HISTORY_RESULT_CHARS = 8_192;
export const MAX_REPL_HISTORY_ERROR_CHARS = 4_096;

function truncateHistoryField(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const omitted = value.length - maxChars;
  return `${firstChars(value, maxChars)}… [truncated ${omitted} chars]`;
}

function estimateJsonBytesWithinLimit(value: unknown, limitBytes: number): boolean {
  let bytes = 0;
  const seen = new Set<object>();
  const walk = (node: unknown, depth: number): boolean => {
    if (bytes > limitBytes || depth > 64) return false;
    if (node === null || node === undefined) {
      bytes += 4;
      return bytes <= limitBytes;
    }
    if (typeof node === 'string') {
      bytes += Buffer.byteLength(node, 'utf8') + 2;
      return bytes <= limitBytes;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      bytes += String(node).length;
      return bytes <= limitBytes;
    }
    if (typeof node === 'bigint') {
      bytes += node.toString().length;
      return bytes <= limitBytes;
    }
    if (typeof node !== 'object') {
      return true;
    }
    if (seen.has(node)) {
      return false;
    }
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        bytes += 2;
        if (bytes > limitBytes) return false;
        for (let i = 0; i < node.length; i += 1) {
          if (i > 0) bytes += 1;
          if (!walk(node[i], depth + 1)) return false;
        }
        return bytes <= limitBytes;
      }
      bytes += 2;
      if (bytes > limitBytes) return false;
      let first = true;
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (!first) bytes += 1;
        first = false;
        bytes += Buffer.byteLength(k, 'utf8') + 3;
        if (bytes > limitBytes) return false;
        if (!walk(v, depth + 1)) return false;
      }
      return bytes <= limitBytes;
    } finally {
      seen.delete(node);
    }
  };
  return walk(value, 0);
}

export interface ReplHistoryEntry {
  readonly ts: string;
  readonly runtime: ReplRuntime;
  readonly expression: string;
  readonly result?: string | undefined;
  readonly error?: string | undefined;
}

export class ReplHistoryStore {
  private readonly bySession = new Map<string, ReplHistoryEntry[]>();
  private readonly maxSessions: number;

  constructor(maxSessions = MAX_REPL_SESSIONS) {
    this.maxSessions = Math.max(1, Math.floor(maxSessions));
  }

  push(sessionId: string, entry: ReplHistoryEntry): void {
    const boundedEntry: ReplHistoryEntry = {
      ts: entry.ts,
      runtime: entry.runtime,
      expression: truncateHistoryField(entry.expression, MAX_REPL_HISTORY_EXPRESSION_CHARS),
      ...(entry.result !== undefined ? { result: truncateHistoryField(entry.result, MAX_REPL_HISTORY_RESULT_CHARS) } : {}),
      ...(entry.error !== undefined ? { error: truncateHistoryField(entry.error, MAX_REPL_HISTORY_ERROR_CHARS) } : {}),
    };
    const existing = this.bySession.get(sessionId);
    const list = existing ?? [];
    list.push(boundedEntry);
    if (list.length > REPL_HISTORY_LIMIT) {
      list.splice(0, list.length - REPL_HISTORY_LIMIT);
    }
    // Promote session to most-recently-used and enforce bounded cross-session LRU cap
    this.bySession.delete(sessionId);
    this.bySession.set(sessionId, list);
    while (this.bySession.size > this.maxSessions) {
      const oldest = this.bySession.keys().next().value;
      if (oldest === undefined) break;
      this.bySession.delete(oldest);
    }
  }

  page(sessionId: string, offset?: number, limit = REPL_HISTORY_PAGE): {
    readonly total: number;
    readonly offset: number;
    readonly limit: number;
    readonly entries: readonly ReplHistoryEntry[];
  } {
    const existing = this.bySession.get(sessionId);
    if (existing) {
      this.bySession.delete(sessionId);
      this.bySession.set(sessionId, existing);
    }
    const list = existing ?? [];
    const safeLimit = Math.max(0, Math.floor(limit));
    const safeOffset =
      offset !== undefined
        ? Math.max(0, Math.floor(offset))
        : Math.max(0, list.length - safeLimit);
    return {
      total: list.length,
      offset: safeOffset,
      limit: safeLimit,
      entries: list.slice(safeOffset, safeOffset + safeLimit),
    };
  }

  clearSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  clear(): void {
    this.bySession.clear();
  }

  get sessionCount(): number {
    return this.bySession.size;
  }
}

/**
 * Split a SQL script on top-level `;` statements while respecting single/double/backtick/bracket quotes,
 * `--` line comments, `/* ... *\/` block comments, and `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END` nesting.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let buf = '';
  let i = 0;
  let triggerDepth = 0;
  let caseDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;
  let pendingTrigger = false;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        buf += '\n';
        inLineComment = false;
      }
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        i += 2;
        inBlockComment = false;
        continue;
      }
      i += 1;
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'") {
        if (next === "'") { buf += "'"; i += 2; continue; }
        inSingle = false;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === '"') {
        if (next === '"') { buf += '"'; i += 2; continue; }
        inDouble = false;
      }
      i += 1;
      continue;
    }
    if (inBacktick) {
      buf += ch;
      if (ch === '`') {
        if (next === '`') { buf += '`'; i += 2; continue; }
        inBacktick = false;
      }
      i += 1;
      continue;
    }
    if (inBracket) {
      buf += ch;
      if (ch === ']') inBracket = false;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') { inLineComment = true; buf += ' '; i += 2; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; buf += ' '; i += 2; continue; }
    if (ch === "'") { inSingle = true; buf += ch; i += 1; continue; }
    if (ch === '"') { inDouble = true; buf += ch; i += 1; continue; }
    if (ch === '`') { inBacktick = true; buf += ch; i += 1; continue; }
    if (ch === '[') { inBracket = true; buf += ch; i += 1; continue; }

    // Detect `CREATE [TEMP|TEMPORARY] TRIGGER`, `BEGIN`, `CASE`, and `END` keywords outside quotes/comments
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end += 1;
      const word = sql.slice(i, end).toUpperCase();
      if (word === 'TRIGGER' && /\bCREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?$/i.test(buf)) {
        pendingTrigger = true;
      } else if (word === 'BEGIN' && pendingTrigger) {
        triggerDepth += 1;
        pendingTrigger = false;
      } else if (word === 'BEGIN' && triggerDepth > 0) {
        triggerDepth += 1;
      } else if (word === 'CASE' && triggerDepth > 0) {
        caseDepth += 1;
      } else if (word === 'END') {
        if (caseDepth > 0) {
          caseDepth -= 1;
        } else if (triggerDepth > 0) {
          triggerDepth -= 1;
        }
      }
      buf += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === ';' && triggerDepth === 0) {
      const trimmed = buf.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      buf = '';
      pendingTrigger = false;
      caseDepth = 0;
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  const tail = buf.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

interface AstGrepNodeLike {
  kind(): string;
  text(): string;
  range(): { start: { index: number }; end: { index: number } };
  children(): AstGrepNodeLike[];
}

interface AstGrepModLike {
  Lang: Readonly<Record<string, unknown>>;
  parse(lang: unknown, source: string): { root(): AstGrepNodeLike };
}

function isAstGrepModLike(mod: unknown): mod is AstGrepModLike {
  if (!mod || typeof mod !== 'object') return false;
  const lang: unknown = Reflect.get(mod, 'Lang');
  return typeof Reflect.get(mod, 'parse') === 'function' && Boolean(lang) && typeof lang === 'object';
}

/** Source of a reviver for `JSON.parse`: a whole number with more digits than a JavaScript number has becomes a BigInt. */
const LONG_AS_BIGINT = String.raw`(k, v, c) => (typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(c.source) ? BigInt(c.source) : v)`;

/**
 * Instrument top-level JS/TS statements via `@ast-grep/napi` so the completion value of the
 * last top-level expression statement (including inside `catch`/`finally` and resetting on control-flow)
 * is captured into a unique `__gv_<uuid>_value` variable without altering function/class bodies.
 */
async function instrumentJsTsScript(
  source: string,
  runtime: 'javascript' | 'typescript',
  bindings: Record<string, unknown>,
): Promise<string> {
  const token = randomUUID().replace(/-/g, '');
  const valVar = `__gv_${token}_value`;
  const hasValVar = `__gv_${token}_has`;
  const logFn = `__gv_${token}_log`;
  const bindingsJson = JSON.stringify(bindings);

  let instrumented = source;
  try {
    const rawAstGrep: unknown = await import('@ast-grep/napi');
    const astGrep = isAstGrepModLike(rawAstGrep) ? rawAstGrep : null;
    const lang = astGrep ? (runtime === 'typescript' ? astGrep.Lang['TypeScript'] : astGrep.Lang['JavaScript']) : undefined;
    if (astGrep && lang !== undefined) {
      const root = astGrep.parse(lang, source).root();
      const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
      const controlKinds = new Set([
        'if_statement',
        'switch_statement',
        'for_statement',
        'for_in_statement',
        'while_statement',
        'do_statement',
        'try_statement',
        'with_statement',
        'labeled_statement',
      ]);
      const visitStatements = (nodes: ReturnType<typeof root.children>): void => {
        for (const child of nodes) {
          const k = child.kind();
          if (k === 'expression_statement') {
            const r = child.range();
            const raw = child.text().trim();
            const stripped = raw.endsWith(';') ? raw.slice(0, -1) : raw;
            if (stripped.length > 0) {
              edits.push({
                start: r.start.index,
                end: r.end.index,
                // Trailing newline before `)` ensures `//` end-of-line comments cannot swallow `);`
                text: `${valVar} = (${stripped}\n); ${hasValVar} = true;`,
              });
            }
          } else if (k === 'try_statement') {
            const r = child.range();
            edits.push({ start: r.start.index, end: r.start.index, text: `${hasValVar} = false; ` });
            for (const sub of child.children()) {
              const sk = sub.kind();
              if (sk === 'statement_block') {
                visitStatements(sub.children());
              } else if (sk === 'catch_clause' || sk === 'finally_clause') {
                for (const inner of sub.children()) {
                  if (inner.kind() === 'statement_block') visitStatements(inner.children());
                }
              }
            }
          } else if (controlKinds.has(k)) {
            const r = child.range();
            edits.push({
              start: r.start.index,
              end: r.start.index,
              text: `${hasValVar} = false; `,
            });
          }
        }
      };
      visitStatements(root.children());
      edits.sort((a, b) => b.start - a.start);
      for (const e of edits) {
        instrumented = `${instrumented.slice(0, e.start)}${e.text}${instrumented.slice(e.end)}`;
      }
    }
  } catch {
    // Fall back to direct source execution if `@ast-grep/napi` cannot parse
  }

  const lines = [
    `import { log as ${logFn} } from 'node:console';`,
    // It has done its work, and would turn other compiled programs that are started here into a Bun, too.
    `delete process.env.BUN_BE_BUN;`,
    `{`,
    `  const __b = JSON.parse(${JSON.stringify(bindingsJson)}, ${LONG_AS_BIGINT});`,
    `  const __defs = Object.create(null);`,
    `  for (const [__k, __v] of Object.entries(__b)) {`,
    `    __defs[__k] = { value: __v, writable: true, enumerable: true, configurable: true };`,
    `  }`,
    `  Object.defineProperties(globalThis, __defs);`,
    `}`,
    `let ${valVar};`,
    `let ${hasValVar} = false;`,
    instrumented,
    `if (${hasValVar} && ${valVar} !== undefined) {`,
    `  ${logFn}(typeof ${valVar} === 'string' ? ${valVar} : Bun.inspect(${valVar}));`,
    `}`,
  ];
  return lines.join('\n');
}

function buildPythonReplScript(source: string, bindings: Record<string, unknown>): string {
  const srcJson = JSON.stringify(source);
  const bindJson = JSON.stringify(JSON.stringify(bindings));
  return [
    PYTHON_PRINTING,
    'import ast, json, sys',
    '__gv_printed = _gv_printing()',
    'sys.stdout, sys.stderr = sys.__stdout__, sys.__stderr__ = __gv_printed(1), __gv_printed(2)',
    `__gv_src = ${srcJson}`,
    `__gv_ns = {"__name__": "__main__"}`,
    `__gv_ns.update(json.loads(${bindJson}))`,
    '__gv_tree = ast.parse(__gv_src, "<repl>", "exec")',
    '__gv_tail = None',
    'if __gv_tree.body and isinstance(__gv_tree.body[-1], ast.Expr):',
    '    __gv_tail = __gv_tree.body.pop()',
    'exec(compile(__gv_tree, "<repl>", "exec"), __gv_ns)',
    'if __gv_tail is not None:',
    '    __gv_val = eval(compile(ast.Expression(__gv_tail.value), "<repl>", "eval"), __gv_ns)',
    '    if __gv_val is not None:',
    '        print(repr(__gv_val))',
  ].join('\n');
}

const SAFE_IN_MEMORY_SQL_PRAGMAS: ReadonlySet<string> = new Set([
  'application_id',
  'case_sensitive_like',
  'collation_list',
  'encoding',
  'foreign_key_check',
  'foreign_key_list',
  'foreign_keys',
  'function_list',
  'index_info',
  'index_list',
  'index_xinfo',
  'integrity_check',
  'quick_check',
  'recursive_triggers',
  'table_info',
  'table_list',
  'table_xinfo',
  'user_version',
]);

interface SqlToken {
  readonly kind: 'word' | 'quoted_ident' | 'dot' | 'other';
  readonly value: string;
}

function tokenizeSqlForValidation(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(sql.length, i + 2);
      continue;
    }
    // Single-quoted string literal (skip content)
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'other', value: "''" });
      continue;
    }
    // Double-quoted or backtick-quoted identifier
    if (ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { val += quote; i += 2; continue; }
          i += 1;
          break;
        }
        val += sql[i]!;
        i += 1;
      }
      tokens.push({ kind: 'quoted_ident', value: val });
      continue;
    }
    // Bracket-quoted identifier
    if (ch === '[') {
      i += 1;
      let val = '';
      while (i < sql.length && sql[i] !== ']') {
        val += sql[i]!;
        i += 1;
      }
      if (i < sql.length) i += 1;
      tokens.push({ kind: 'quoted_ident', value: val });
      continue;
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', value: '.' });
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end]!)) end += 1;
      tokens.push({ kind: 'word', value: sql.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: 'other', value: ch });
    i += 1;
  }
  return tokens;
}

/**
 * Enforce strict `:memory:` confinement for SQL REPL statements:
 * blocks `ATTACH`, `DETACH`, `VACUUM ... INTO`, `load_extension`, and all non-allowlisted
 * (filesystem / schema-tampering) `PRAGMA` statements.
 */
export function assertSafeInMemorySqlStatements(statements: readonly string[]): void {
  for (const stmt of statements) {
    const tokens = tokenizeSqlForValidation(stmt);
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens[idx]!;
      const upper = tok.value.toUpperCase();
      const lower = tok.value.toLowerCase();

      if (tok.kind === 'word' && (upper === 'ATTACH' || upper === 'DETACH')) {
        throw new Error(`SQL REPL refused: ${upper} DATABASE is not allowed in the in-memory SQL runtime.`);
      }
      if ((tok.kind === 'word' || tok.kind === 'quoted_ident') && lower === 'load_extension') {
        throw new Error('SQL REPL refused: load_extension() is not allowed in the in-memory SQL runtime.');
      }
      if (tok.kind === 'word' && upper === 'VACUUM') {
        const t1 = tokens[idx + 1];
        const t2 = tokens[idx + 2];
        if (
          (t1?.kind === 'word' && t1.value.toUpperCase() === 'INTO')
          || (t2?.kind === 'word' && t2.value.toUpperCase() === 'INTO')
        ) {
          throw new Error('SQL REPL refused: VACUUM INTO is not allowed in the in-memory SQL runtime.');
        }
      }
      if (tok.kind === 'word' && upper === 'PRAGMA') {
        let nameTok = tokens[idx + 1];
        // Handle optional schema prefix: `PRAGMA main.<pragma_name>`
        if (
          nameTok
          && (nameTok.kind === 'word' || nameTok.kind === 'quoted_ident')
          && tokens[idx + 2]?.kind === 'dot'
        ) {
          nameTok = tokens[idx + 3];
        }
        const pragmaName =
          nameTok && (nameTok.kind === 'word' || nameTok.kind === 'quoted_ident')
            ? nameTok.value.toLowerCase()
            : '';
        if (!pragmaName || !SAFE_IN_MEMORY_SQL_PRAGMAS.has(pragmaName)) {
          throw new Error(
            `SQL REPL refused: PRAGMA "${pragmaName || 'unknown'}" is not allowed in the in-memory SQL runtime.`,
          );
        }
      }
    }
  }
}

function buildSqlReplScript(sql: string, bindings: Record<string, unknown>): string {
  const statements = splitSqlStatements(sql);
  assertSafeInMemorySqlStatements(statements);
  const stmtsJson = JSON.stringify(statements);
  const bindingsJson = JSON.stringify(bindings);
  return [
    `import { Database } from 'bun:sqlite';`,
    `const db = new Database(':memory:', { strict: true, safeIntegers: true });`,
    `db.run('PRAGMA trusted_schema = OFF');`,
    `const stmts = JSON.parse(${JSON.stringify(stmtsJson)});`,
    `const whole = ${LONG_AS_BIGINT};`,
    `const fits = (k, v, c) => { const n = whole(k, v, c); return typeof n === 'bigint' && BigInt.asIntN(64, n) !== n ? v : n; };`,
    `const rawBindings = Object.assign(Object.create(null), JSON.parse(${JSON.stringify(bindingsJson)}, fits));`,
    `const replacer = (_k, v) => (typeof v === 'bigint' ? JSON.rawJSON(v.toString()) : v);`,
    `let lastOutput = { rows: [] };`,
    `for (const sql of stmts) {`,
    `  const stmt = db.query(sql);`,
    `  const params = Object.create(null);`,
    `  for (const [k, v] of Object.entries(rawBindings)) {`,
    `    const re = new RegExp('[$:@]' + k.replace(/[.*+?^$()|[\\]{}\\\\]/g, '\\\\$&') + '(?![A-Za-z0-9_])');`,
    `    if (re.test(sql)) params[k] = v;`,
    `  }`,
    `  const hasParams = Object.keys(params).length > 0;`,
    `  if (stmt.columnNames.length > 0) {`,
    `    const rows = hasParams ? stmt.all(params) : stmt.all();`,
    `    lastOutput = { rows };`,
    `  } else {`,
    `    const info = hasParams ? stmt.run(params) : stmt.run();`,
    `    lastOutput = { changes: info.changes, lastInsertRowid: info.lastInsertRowid };`,
    `  }`,
    `}`,
    `console.log(JSON.stringify(lastOutput, replacer));`,
  ].join('\n');
}

function shellQuoteReplArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function extractPathCandidatesFromBindings(
  bindings: Record<string, unknown> | undefined,
): string[] {
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || out.length >= 64 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (
        trimmed.length > 0
        && trimmed.length <= 2048
        && !trimmed.includes('\n')
        && (trimmed.includes('/') || trimmed.includes('\\') || trimmed.startsWith('~') || trimmed.startsWith('.'))
      ) {
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (out.length >= 64) break;
        walk(item, depth + 1);
      }
      return;
    }
    if (typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) {
        if (out.length >= 64) break;
        walk(v, depth + 1);
      }
    }
  };
  walk(bindings, 0);
  return out;
}

function checkGraphqlComplexity(doc: DocumentNode): string | undefined {
  let totalSelections = 0;
  let totalFragmentSpreads = 0;
  const stack: Array<{ readonly set: SelectionSetNode; readonly depth: number }> = [];

  for (const def of doc.definitions) {
    if (
      (def.kind === 'OperationDefinition' || def.kind === 'FragmentDefinition')
      && def.selectionSet
    ) {
      stack.push({ set: def.selectionSet, depth: 1 });
    }
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_GRAPHQL_DEPTH) {
      return `GraphQL error: selection nesting depth exceeds maximum (${MAX_GRAPHQL_DEPTH}).`;
    }
    for (const sel of frame.set.selections) {
      totalSelections += 1;
      if (totalSelections > MAX_GRAPHQL_SELECTIONS) {
        return `GraphQL error: selection count exceeds maximum (${MAX_GRAPHQL_SELECTIONS}).`;
      }
      if (sel.kind === 'FragmentSpread') {
        totalFragmentSpreads += 1;
        if (totalFragmentSpreads > MAX_GRAPHQL_FRAGMENT_SPREADS) {
          return `GraphQL error: fragment spread count exceeds maximum (${MAX_GRAPHQL_FRAGMENT_SPREADS}).`;
        }
      } else if (sel.selectionSet) {
        stack.push({ set: sel.selectionSet, depth: frame.depth + 1 });
      }
    }
  }
  return undefined;
}

function evalGraphqlInProcess(
  expression: string,
  bindings: Record<string, unknown>,
): { readonly ok: boolean; readonly output: string; readonly error?: string | undefined } {
  try {
    const doc = parseGraphQL(expression, { maxTokens: MAX_GRAPHQL_TOKENS });
    const complexityError = checkGraphqlComplexity(doc);
    if (complexityError) {
      return { ok: false, output: '', error: complexityError };
    }
    const normalized = printGraphQL(doc);
    const operations: Array<{ readonly operation: string; readonly name?: string | undefined; readonly variables: string[] }> = [];
    const fragments: string[] = [];
    for (const def of doc.definitions) {
      if (def.kind === 'OperationDefinition') {
        operations.push({
          operation: def.operation,
          ...(def.name ? { name: def.name.value } : {}),
          variables: (def.variableDefinitions ?? []).map((v) => v.variable.name.value),
        });
      } else if (def.kind === 'FragmentDefinition') {
        fragments.push(def.name.value);
      }
    }
    const schemaSdl = typeof bindings['schema'] === 'string' ? bindings['schema'] : undefined;
    if (schemaSdl) {
      const schemaDoc = parseGraphQL(schemaSdl, { maxTokens: MAX_GRAPHQL_SCHEMA_TOKENS });
      const schema = buildASTSchema(schemaDoc);
      const errs = validateGraphQL(schema, doc, undefined, { maxErrors: MAX_GRAPHQL_VALIDATION_ERRORS });
      const payload = {
        normalized,
        operations,
        fragments,
        valid: errs.length === 0,
        ...(errs.length > 0 ? { errors: errs.map((e) => e.message) } : {}),
      };
      return {
        ok: errs.length === 0,
        output: JSON.stringify(payload, null, 2),
        ...(errs.length > 0 ? { error: errs.map((e) => e.message).join('; ') } : {}),
      };
    }
    return {
      ok: true,
      output: JSON.stringify({ normalized, operations, fragments }, null, 2),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: '', error: `GraphQL error: ${msg}` };
  }
}

export interface ReplEvalRequest {
  readonly runtime: ReplRuntime;
  readonly expression: string;
  readonly bindings?: Record<string, unknown> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  readonly sessionFolder?: string | undefined;
  readonly requireSandbox?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly hasOsContainment?: (() => boolean) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function runReplEval(req: ReplEvalRequest): Promise<{ readonly ok: boolean; readonly output: string; readonly error?: string | undefined }> {
  const bindings = req.bindings ?? {};
  if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
    return { ok: false, output: '', error: 'bindings must be a plain JSON object (arrays and null are refused).' };
  }

  // Enforce pre-parse byte cap on expression and bindings across ALL runtimes before AST/SQL/GraphQL parsing or JSON serialization
  const exprBytes = Buffer.byteLength(req.expression, 'utf8');
  if (exprBytes > MAX_REPL_SCRIPT_BYTES) {
    return { ok: false, output: '', error: `REPL ${req.runtime} input exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
  }
  if (!estimateJsonBytesWithinLimit(bindings, MAX_REPL_SCRIPT_BYTES - exprBytes)) {
    return { ok: false, output: '', error: `REPL ${req.runtime} input exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
  }

  if (req.runtime === 'graphql') {
    if (req.signal?.aborted) {
      return { ok: false, output: '', error: 'REPL graphql aborted.' };
    }
    const schemaBytes = typeof bindings['schema'] === 'string' ? Buffer.byteLength(bindings['schema'], 'utf8') : 0;
    if (exprBytes + schemaBytes > MAX_REPL_SCRIPT_BYTES) {
      return { ok: false, output: '', error: `REPL graphql input exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
    }
    return evalGraphqlInProcess(req.expression, bindings);
  }

  let cmd: string[];
  let script: string;
  if (req.runtime === 'javascript' || req.runtime === 'typescript') {
    script = await instrumentJsTsScript(req.expression, req.runtime, bindings);
    cmd = ['bun', ...OWN_BUN_ARGS, '-e', script];
  } else if (req.runtime === 'python') {
    script = buildPythonReplScript(req.expression, bindings);
    cmd = ['python3', '-I', '-c', script];
  } else {
    try {
      script = buildSqlReplScript(req.expression, bindings);
    } catch (err) {
      return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
    }
    cmd = ['bun', ...LEAVING_BUN_ARGS, '-e', script];
  }

  if (Buffer.byteLength(script, 'utf8') > MAX_REPL_SCRIPT_BYTES) {
    return { ok: false, output: '', error: `REPL script exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
  }

  const timeoutMs = req.timeoutMs === 0 ? 0 : (req.timeoutMs ?? DEFAULT_REPL_TIMEOUT_MS);
  const needsOsContainment = Boolean(req.requireSandbox || req.isolateNetwork);
  const hasBackend = req.hasOsContainment
    ? req.hasOsContainment()
    : hasOsContainmentBackend();
  if (needsOsContainment && !hasBackend) {
    return {
      ok: false,
      output: '',
      error: req.isolateNetwork
        ? 'Refused to execute REPL with isolateNetwork=true because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.'
        : 'Refused to execute REPL because OS sandbox containment (bwrap, seatbelt, or Landlock) is required but unavailable on this host.',
    };
  }
  let res: Awaited<ReturnType<typeof runContained>>;
  try {
    res = await runContained(cmd, {
      cwd: req.cwd,
      workspaceRoot: req.workspaceRoot,
      ...(req.additionalWorkspaceRoots && req.additionalWorkspaceRoots.length > 0 ? { additionalWorkspaceRoots: req.additionalWorkspaceRoots } : {}),
      ...(req.extraRwBinds && req.extraRwBinds.length > 0 ? { extraRwBinds: req.extraRwBinds } : {}),
      ...(req.extraRoBinds && req.extraRoBinds.length > 0 ? { extraRoBinds: req.extraRoBinds } : {}),
      ...(req.readOnlyCwd ? { readOnlyCwd: true } : {}),
      ...(req.sessionFolder ? { sessionFolder: req.sessionFolder } : {}),
      isOwnBun: req.runtime !== 'python',
      useBubblewrap: true,
      ...(req.requireSandbox ? { boundary: 'required' as const } : {}),
      ...(req.isolateNetwork ? { isolateNetwork: true } : {}),
      ...(timeoutMs > 0 ? { timeoutMs } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      longOutput: { shown: MAX_EXEC_OUTPUT_BYTES, folder: req.sessionFolder ? join(req.sessionFolder, 'tmp') : undefined },
    });
  } catch (err) {
    if (err instanceof ContainmentUnavailableError) {
      return { ok: false, output: '', error: err.message };
    }
    throw err;
  }

  const out = [res.stdout.trimEnd(), ...(res.newFileNotes ?? [])].filter(Boolean).join('\n');
  const err = res.stderr.trimEnd();
  const combined = [out, err ? `[stderr]\n${err}` : ''].filter(Boolean).join('\n');
  if (res.timedOut || res.aborted) {
    return { ok: false, output: combined, error: `REPL ${req.runtime} ${res.timedOut ? `timed out after ${timeoutMs}ms` : 'aborted.'}` };
  }
  if (res.exitCode !== 0) {
    const reason = err || `REPL ${req.runtime} exited with code ${res.exitCode}`;
    return { ok: false, output: out, error: res.outOfMemory ? `${reason}\n${OUT_OF_MEMORY}` : reason };
  }
  return { ok: true, output: combined || '(no output)' };
}

export function createReplTool(
  historyStore = new ReplHistoryStore(),
  folderOf: (sessionId: string) => string | undefined = (sessionId) => sessionFolder(sessionId),
): CoreToolDefinition<{
  mode: 'eval' | 'history';
  runtime?: ReplRuntime | undefined;
  expression?: string | undefined;
  timeout_ms?: number | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  bindings?: Record<string, unknown> | undefined;
  requireSandbox?: boolean | undefined;
  isolateNetwork?: boolean | undefined;
}> {
  return {
    name: 'repl',
    riskClass: 'exec',
    description: 'Stateless contained REPL for javascript, typescript, python, sql (in-memory SQLite), and graphql (parse/validate), with 200-entry session history.',
    inputSchema: z.object({
      mode: z.enum(['eval', 'history']).describe('Evaluate an expression or inspect session REPL history'),
      runtime: z.enum(['javascript', 'typescript', 'python', 'sql', 'graphql']).optional().describe('Target runtime (default javascript)'),
      expression: z.string().optional().describe('Code/query to evaluate (required when mode="eval")'),
      timeout_ms: z.number().int().nonnegative().optional().describe('Timeout in ms (default 120000; 0 waits for completion/cancellation)'),
      offset: z.number().int().nonnegative().optional().describe('History pagination offset (oldest-first)'),
      limit: z.number().int().nonnegative().optional().describe('History page size (default 20)'),
      bindings: z.record(z.unknown()).optional().describe('Plain JSON object of named bindings injected into the eval'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input) {
      if (input.mode === 'history') return { label: 'Reading REPL history' };
      const rt = input.runtime ?? 'javascript';
      const expr = input.expression ?? '';
      const preview = firstChars(expr.replace(/\s+/g, ' ').trim(), 60);
      let command: string | undefined;
      if (rt !== 'graphql' && expr.length > 0) {
        if (rt === 'python') {
          command = `python3 -I -c ${shellQuoteReplArg(expr)}`;
        } else if (rt === 'sql') {
          command = `sqlite3 :memory: ${shellQuoteReplArg(expr)}`;
        } else {
          command = `bun --no-env-file -e ${shellQuoteReplArg(expr)}`;
        }
      }
      const targetPaths = extractPathCandidatesFromBindings(input.bindings);
      return {
        label: `REPL (${rt}): ${preview}`,
        ...(command !== undefined ? { command } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      };
    },
    async execute(input, ctx) {
      if (input.mode === 'history') {
        const page = historyStore.page(ctx.sessionId, input.offset, input.limit ?? REPL_HISTORY_PAGE);
        return {
          ok: true,
          output: JSON.stringify(page, null, 2),
          summary: `${page.entries.length}/${page.total} entries`,
        };
      }
      if (!input.expression || input.expression.trim().length === 0) {
        return { ok: false, output: '', error: 'expression is required when mode="eval".' };
      }
      assertNoUnconsumedSecretRefs({ expression: input.expression, bindings: input.bindings }, 'repl tool input');
      if (input.bindings !== undefined && (typeof input.bindings !== 'object' || input.bindings === null || Array.isArray(input.bindings))) {
        return { ok: false, output: '', error: 'bindings must be a plain JSON object.' };
      }
      const runtime: ReplRuntime = input.runtime ?? 'javascript';
      const cwd = assertWithinWorkspace(ctx.workspaceRoot, '.');
      const containment = resolveToolContainment(ctx, {
        requireSandbox: input.requireSandbox,
        isolateNetwork: input.isolateNetwork,
      });
      if (runtime !== 'graphql' && containment.blockedError) {
        historyStore.push(ctx.sessionId, {
          ts: new Date().toISOString(),
          runtime,
          expression: input.expression,
          error: containment.blockedError,
        });
        return {
          ok: false,
          output: '',
          error: containment.blockedError,
          summary: `${runtime} containment unavailable`,
        };
      }
      const wsRoots = resolveWorkspaceRoots(ctx);
      const binds = resolveContainedWorkspaceBinds(ctx, cwd, wsRoots);
      const res = await runReplEval({
        runtime,
        expression: input.expression,
        bindings: input.bindings,
        timeoutMs: input.timeout_ms,
        cwd,
        workspaceRoot: ctx.workspaceRoot,
        ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
        ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
        ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
        ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
        sessionFolder: folderOf(ctx.sessionId),
        requireSandbox: containment.requireBoundary,
        isolateNetwork: containment.isolateNetwork,
        hasOsContainment: ctx.hasOsContainment,
        signal: ctx.signal,
      });
      historyStore.push(ctx.sessionId, {
        ts: new Date().toISOString(),
        runtime,
        expression: input.expression,
        ...(res.ok ? { result: res.output } : { error: res.error ?? 'eval failed' }),
      });
      return {
        ok: res.ok,
        output: res.output,
        ...(res.error ? { error: res.error } : {}),
        summary: `${runtime} ${res.ok ? 'ok' : 'error'}`,
      };
    },
  };
}
