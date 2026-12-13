import { randomUUID } from 'node:crypto';
import { parse as parseGraphQL, print as printGraphQL, buildSchema, validate as validateGraphQL } from 'graphql';
import { z } from 'zod';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, detectBubblewrapPath, detectSeatbeltPath, runContained } from '@goodvibes/sandbox';
import type { CoreToolDefinition } from '../index.ts';

/**
 * Contained stateless REPL supporting `javascript`, `typescript`, `python`, `sql`, and `graphql`,
 * lifted from `main@0793f5bee:platform/tools/repl/**`.
 *
 * All executed runtimes (`javascript`, `typescript`, `python`, `sql`) run inside `runContained`
 * (never host `eval` or `vm`) so OS containment and secret-env scrubbing match `exec`.
 */

export type ReplRuntime = 'javascript' | 'typescript' | 'python' | 'sql' | 'graphql';
export const MAX_REPL_SCRIPT_BYTES = 120_000;
export const REPL_HISTORY_LIMIT = 200;
export const REPL_HISTORY_PAGE = 20;
export const DEFAULT_REPL_TIMEOUT_MS = 120_000;

export interface ReplHistoryEntry {
  readonly ts: string;
  readonly runtime: ReplRuntime;
  readonly expression: string;
  readonly result?: string | undefined;
  readonly error?: string | undefined;
}

export class ReplHistoryStore {
  private readonly bySession = new Map<string, ReplHistoryEntry[]>();

  push(sessionId: string, entry: ReplHistoryEntry): void {
    const list = this.bySession.get(sessionId) ?? [];
    list.push(entry);
    if (list.length > REPL_HISTORY_LIMIT) {
      list.splice(0, list.length - REPL_HISTORY_LIMIT);
    }
    this.bySession.set(sessionId, list);
  }

  page(sessionId: string, offset?: number, limit = REPL_HISTORY_PAGE): {
    readonly total: number;
    readonly offset: number;
    readonly limit: number;
    readonly entries: readonly ReplHistoryEntry[];
  } {
    const list = this.bySession.get(sessionId) ?? [];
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
    const astGrep = (await import('@ast-grep/napi')) as unknown as AstGrepModLike;
    const lang = runtime === 'typescript' ? astGrep.Lang['TypeScript'] : astGrep.Lang['JavaScript'];
    if (astGrep && typeof astGrep.parse === 'function' && lang !== undefined) {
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
    `{`,
    `  const __b = JSON.parse(${JSON.stringify(bindingsJson)});`,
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
    'import ast, json',
    `__gv_src = ${srcJson}`,
    `__gv_ns = {}`,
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

function buildSqlReplScript(sql: string, bindings: Record<string, unknown>): string {
  const statements = splitSqlStatements(sql);
  const stmtsJson = JSON.stringify(statements);
  const bindingsJson = JSON.stringify(bindings);
  return [
    `import { Database } from 'bun:sqlite';`,
    `const db = new Database(':memory:', { strict: true });`,
    `const stmts = JSON.parse(${JSON.stringify(stmtsJson)});`,
    `const rawBindings = Object.assign(Object.create(null), JSON.parse(${JSON.stringify(bindingsJson)}));`,
    `const replacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);`,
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

function evalGraphqlInProcess(
  expression: string,
  bindings: Record<string, unknown>,
): { readonly ok: boolean; readonly output: string; readonly error?: string | undefined } {
  try {
    const doc = parseGraphQL(expression);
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
      const schema = buildSchema(schemaSdl);
      const errs = validateGraphQL(schema, doc);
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
  readonly requireSandbox?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

export async function runReplEval(req: ReplEvalRequest): Promise<{ readonly ok: boolean; readonly output: string; readonly error?: string | undefined }> {
  const bindings = req.bindings ?? {};
  if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
    return { ok: false, output: '', error: 'bindings must be a plain JSON object (arrays and null are refused).' };
  }

  if (req.runtime === 'graphql') {
    const schemaBytes = typeof bindings['schema'] === 'string' ? Buffer.byteLength(bindings['schema'], 'utf8') : 0;
    const exprBytes = Buffer.byteLength(req.expression, 'utf8');
    if (exprBytes + schemaBytes > MAX_REPL_SCRIPT_BYTES) {
      return { ok: false, output: '', error: `REPL graphql input exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
    }
    const gqlRes = evalGraphqlInProcess(req.expression, bindings);
    const out = redactLocalText(gqlRes.output, req.secretValues);
    const err = gqlRes.error !== undefined ? redactLocalText(gqlRes.error, req.secretValues) : undefined;
    return {
      ok: gqlRes.ok,
      output: out,
      ...(err !== undefined ? { error: err } : {}),
    };
  }

  let cmd: string[];
  let script: string;
  if (req.runtime === 'javascript' || req.runtime === 'typescript') {
    script = await instrumentJsTsScript(req.expression, req.runtime, bindings);
    cmd = ['bun', '--no-env-file', '-e', script];
  } else if (req.runtime === 'python') {
    script = buildPythonReplScript(req.expression, bindings);
    cmd = ['python3', '-I', '-c', script];
  } else {
    script = buildSqlReplScript(req.expression, bindings);
    cmd = ['bun', '--no-env-file', '-e', script];
  }

  if (Buffer.byteLength(script, 'utf8') > MAX_REPL_SCRIPT_BYTES) {
    return { ok: false, output: '', error: `REPL script exceeds ${MAX_REPL_SCRIPT_BYTES} byte limit.` };
  }

  const timeoutMs = req.timeoutMs === 0 ? 0 : (req.timeoutMs ?? DEFAULT_REPL_TIMEOUT_MS);
  const res = await runContained(cmd, {
    cwd: req.cwd,
    workspaceRoot: req.workspaceRoot,
    useBubblewrap: true,
    ...(req.requireSandbox ? { boundary: 'required' as const } : {}),
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
  });

  const out = redactLocalText(res.stdout, req.secretValues).trimEnd();
  const err = redactLocalText(res.stderr, req.secretValues).trimEnd();
  if (res.timedOut) {
    return { ok: false, output: out, error: `REPL ${req.runtime} timed out after ${timeoutMs}ms` };
  }
  if (res.exitCode !== 0) {
    return { ok: false, output: out, error: err || `REPL ${req.runtime} exited with code ${res.exitCode}` };
  }
  const combined = [out, err ? `[stderr]\n${err}` : ''].filter(Boolean).join('\n');
  return { ok: true, output: combined || '(no output)' };
}

export function createReplTool(historyStore = new ReplHistoryStore()): CoreToolDefinition<{
  mode: 'eval' | 'history';
  runtime?: ReplRuntime | undefined;
  expression?: string | undefined;
  timeout_ms?: number | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  bindings?: Record<string, unknown> | undefined;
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
    }),
    describeActivity(input) {
      if (input.mode === 'history') return { label: 'Reading REPL history' };
      const rt = input.runtime ?? 'javascript';
      const preview = redactLocalText((input.expression ?? '').replace(/\s+/g, ' ').trim()).slice(0, 60);
      return { label: `REPL (${rt}): ${preview}` };
    },
    async execute(input, ctx) {
      const extraSecrets = ctx.secretValuesProvider?.();
      if (input.mode === 'history') {
        const page = historyStore.page(ctx.sessionId, input.offset, input.limit ?? REPL_HISTORY_PAGE);
        const redactedPage = {
          ...page,
          entries: page.entries.map((entry) => ({
            ...entry,
            expression: redactLocalText(entry.expression, extraSecrets),
            ...(entry.result !== undefined ? { result: redactLocalText(entry.result, extraSecrets) } : {}),
            ...(entry.error !== undefined ? { error: redactLocalText(entry.error, extraSecrets) } : {}),
          })),
        };
        return {
          ok: true,
          output: JSON.stringify(redactedPage, null, 2),
          summary: `${redactedPage.entries.length}/${redactedPage.total} entries`,
        };
      }
      if (!input.expression || input.expression.trim().length === 0) {
        return { ok: false, output: '', error: 'expression is required when mode="eval".' };
      }
      if (input.bindings !== undefined && (typeof input.bindings !== 'object' || input.bindings === null || Array.isArray(input.bindings))) {
        return { ok: false, output: '', error: 'bindings must be a plain JSON object.' };
      }
      const runtime: ReplRuntime = input.runtime ?? 'javascript';
      const cwd = assertWithinWorkspace(ctx.workspaceRoot, '.');
      const requireSandbox = Boolean(ctx.exposure?.isExposed(ctx.sessionId)) && Boolean(detectBubblewrapPath() || detectSeatbeltPath());
      const res = await runReplEval({
        runtime,
        expression: input.expression,
        bindings: input.bindings,
        timeoutMs: input.timeout_ms,
        cwd,
        workspaceRoot: ctx.workspaceRoot,
        requireSandbox,
        signal: ctx.signal,
        secretValues: extraSecrets,
      });
      historyStore.push(ctx.sessionId, {
        ts: new Date().toISOString(),
        runtime,
        expression: redactLocalText(input.expression, extraSecrets),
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
