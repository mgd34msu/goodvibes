/** What GoodVibes itself does with the code of the REPL before it runs. For long code a thread does it ("prepare-worker-entry.ts"). */
import { randomUUID } from 'node:crypto';
import { inBackground } from '@goodvibes/sandbox/worker-thread-state';

/** Code that a program is to run, or a GraphQL query, which no program runs. */
export type ReplCode =
  | { readonly runtime: 'javascript' | 'typescript' | 'sql'; readonly expression: string }
  | { readonly runtime: 'graphql'; readonly expression: string; readonly schema?: string | undefined };

export interface ReplAnswer {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string | undefined;
}

/** JavaScript and TypeScript that print their last value, the statements of SQL as JSON, or what there is to say about a query. */
export type PreparedCode = string | ReplAnswer;

/** Throws when the code may not run. */
export function prepareCode(code: ReplCode): Promise<PreparedCode> | PreparedCode {
  if (code.runtime === 'graphql') return checkGraphql(code.expression, code.schema);
  return code.runtime === 'sql' ? safeSqlStatements(code.expression) : printLastValue(code.expression, code.runtime);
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

function safeSqlStatements(sql: string): string {
  const statements = splitSqlStatements(sql);
  assertSafeInMemorySqlStatements(statements);
  return JSON.stringify(statements);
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

/**
 * Instrument top-level JS/TS statements via `@ast-grep/napi` so the completion value of the
 * last top-level expression statement (including inside `catch`/`finally` and resetting on control-flow)
 * is captured into a unique `__gv_<uuid>_value` variable without altering function/class bodies.
 */
async function printLastValue(source: string, runtime: 'javascript' | 'typescript'): Promise<string> {
  const token = randomUUID().replace(/-/g, '');
  const valVar = `__gv_${token}_value`;
  const hasValVar = `__gv_${token}_has`;
  const logFn = `__gv_${token}_log`;

  let instrumented = source;
  try {
    const rawAstGrep: unknown = await inBackground(() => import('@ast-grep/napi'));
    const astGrep = isAstGrepModLike(rawAstGrep) ? rawAstGrep : null;
    const lang = astGrep ? (runtime === 'typescript' ? astGrep.Lang['TypeScript'] : astGrep.Lang['JavaScript']) : undefined;
    if (astGrep && lang !== undefined) {
      const root = astGrep.parse(lang, source).root();
      // In the order of the source, each behind the one before.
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
      const pieces: string[] = [];
      let at = 0;
      for (const e of edits) {
        pieces.push(source.slice(at, e.start), e.text);
        at = e.end;
      }
      pieces.push(source.slice(at));
      instrumented = pieces.join('');
    }
  } catch {
    // Fall back to direct source execution if `@ast-grep/napi` cannot parse
  }

  return [
    `import { log as ${logFn} } from 'node:console';`,
    `let ${valVar};`,
    `let ${hasValVar} = false;`,
    instrumented,
    `if (${hasValVar} && ${valVar} !== undefined) {`,
    `  ${logFn}(typeof ${valVar} === 'string' ? ${valVar} : Bun.inspect(${valVar}));`,
    `}`,
  ].join('\n');
}

const MAX_GRAPHQL_VALIDATION_ERRORS = 50;

async function checkGraphql(expression: string, schemaSdl: string | undefined): Promise<ReplAnswer> {
  const { parse, print, buildASTSchema, validate } = await inBackground(() => import('graphql'));
  try {
    const doc = parse(expression);
    const normalized = print(doc);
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
    if (!schemaSdl) return { ok: true, output: JSON.stringify({ normalized, operations, fragments }, null, 2) };
    const schema = buildASTSchema(parse(schemaSdl));
    const errs = validate(schema, doc, undefined, { maxErrors: MAX_GRAPHQL_VALIDATION_ERRORS });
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
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, output: '', error: 'GraphQL error: this is nested too deeply to be read. Put the inner parts into fragments.' };
    return { ok: false, output: '', error: `GraphQL error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
