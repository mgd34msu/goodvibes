import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import {
  afterAwake,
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
import { askScriptThread, QUICK_CHARS } from '../script-thread.ts';
import { prepareCode, type PreparedCode, type ReplAnswer, type ReplCode } from './prepare.ts';
import { PYTHON_PRINTING } from './python-printing.ts';

export * from './python-kernel.ts';
export { assertSafeInMemorySqlStatements, splitSqlStatements } from './prepare.ts';

/**
 * Contained stateless REPL supporting `javascript`, `typescript`, `python`, `sql`, and `graphql`.
 *
 * All executed runtimes (`javascript`, `typescript`, `python`, `sql`) run inside `runContained`
 * (never host `eval` or `vm`) so OS containment and secret-env scrubbing match `exec`.
 */

export type ReplRuntime = 'javascript' | 'typescript' | 'python' | 'sql' | 'graphql';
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
  // Copied: a part of a text keeps the whole of it in memory.
  return Buffer.from(`${firstChars(value, maxChars)}… [truncated ${omitted} chars]`).toString();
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

/** Source of a reviver for `JSON.parse`: a whole number with more digits than a JavaScript number has becomes a BigInt. */
const LONG_AS_BIGINT = String.raw`(k, v, c) => (typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(c.source) ? BigInt(c.source) : v)`;

function buildJsReplScript(prepared: string, bindings: Record<string, unknown>): string {
  return [
    // It has done its work, and would turn other compiled programs that are started here into a Bun, too.
    `delete process.env.BUN_BE_BUN;`,
    `{`,
    `  const __b = JSON.parse(${JSON.stringify(JSON.stringify(bindings))}, ${LONG_AS_BIGINT});`,
    `  const __defs = Object.create(null);`,
    `  for (const [__k, __v] of Object.entries(__b)) {`,
    `    __defs[__k] = { value: __v, writable: true, enumerable: true, configurable: true };`,
    `  }`,
    `  Object.defineProperties(globalThis, __defs);`,
    `}`,
    prepared,
  ].join('\n');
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

/** Runs the Python script in the file at `path` as that of `-c`. */
const pythonFromFile = (path: string): string => `exec(compile(open(${JSON.stringify(path)}, "rb").read(), "<string>", "exec"))`;

/** Runs the script in the file at `path` as Bun runs the one of `-e`: as a file in the folder. */
const bunFromFile = (path: string): string => `const contents = require('node:fs').readFileSync(${JSON.stringify(path)}, 'utf8');
const path = require('node:path').join(process.cwd(), '[repl]');
Bun.plugin({ name: 'repl', setup: (build) => build.module(path, () => ({ contents, loader: 'tsx' })) });
Bun.main = path;
await import(path);`;

/** `statements`: a list as JSON. */
function buildSqlReplScript(statements: string, bindings: Record<string, unknown>): string {
  return [
    `import { Database } from 'bun:sqlite';`,
    `const db = new Database(':memory:', { strict: true, safeIntegers: true });`,
    `db.run('PRAGMA trusted_schema = OFF');`,
    `const stmts = JSON.parse(${JSON.stringify(statements)});`,
    `const whole = ${LONG_AS_BIGINT};`,
    `const fits = (k, v, c) => { const n = whole(k, v, c); return typeof n === 'bigint' && BigInt.asIntN(64, n) !== n ? v : n; };`,
    `const rawBindings = Object.assign(Object.create(null), JSON.parse(${JSON.stringify(JSON.stringify(bindings))}, fits));`,
    `const replacer = (_k, v) => (typeof v === 'bigint' ? JSON.rawJSON(v.toString()) : v);`,
    `const show = (result) => console.log(JSON.stringify(result, replacer));`,
    // Columns of the same name would be one in an object, and `columnNames` has them only once. SQLite calls those of a query within another one `id` and `id:1`.
    `const namesOf = (stmt, sql, { length }) => {`,
    `  if (stmt.columnNames.length === length) return stmt.columnNames;`,
    `  try { return db.query('SELECT * FROM (' + sql + '\\n) LIMIT 0').columnNames; } catch { return []; }`,
    `};`,
    `const asObjects = (rows, names) => (names.length === rows[0].length ? rows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]]))) : rows);`,
    `if (stmts.length === 0) show({ rows: [] });`,
    `for (const [at, sql] of stmts.entries()) {`,
    `  const stmt = db.query(sql);`,
    `  const params = Object.create(null);`,
    `  for (const [k, v] of Object.entries(rawBindings)) {`,
    `    const re = new RegExp('[$:@]' + k.replace(/[.*+?^$()|[\\]{}\\\\]/g, '\\\\$&') + '(?![A-Za-z0-9_])');`,
    `    if (re.test(sql)) params[k] = v;`,
    `  }`,
    `  const hasParams = Object.keys(params).length > 0;`,
    `  const isLast = at === stmts.length - 1;`,
    `  if (stmt.columnNames.length > 0) {`,
    `    const rows = hasParams ? stmt.values(params) : stmt.values();`,
    `    if (rows.length > 0) show({ rows: asObjects(rows, namesOf(stmt, sql, rows[0])) });`,
    // A PRAGMA that sets something has a column, but nothing in it.
    `    else if (isLast || !/^\\s*pragma\\b/i.test(sql)) show({ rows });`,
    `  } else {`,
    `    const info = hasParams ? stmt.run(params) : stmt.run();`,
    `    if (isLast) show({ changes: info.changes, lastInsertRowid: info.lastInsertRowid });`,
    `  }`,
    `}`,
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

const BUNDLED_WORKER = '/$bunfs/root/packages/tools-core/src/repl/prepare-worker-entry.js';

/** Throws when the code may not run, and when `signal` ends it. */
async function prepare(code: ReplCode, signal: AbortSignal): Promise<PreparedCode> {
  // What a query asks for can take long however short it is.
  if (code.runtime !== 'graphql' && code.expression.length <= QUICK_CHARS) return prepareCode(code);
  const worker = import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER) ? BUNDLED_WORKER : new URL('./prepare-worker-entry.ts', import.meta.url);
  return askScriptThread<PreparedCode>(worker, code, signal);
}

export async function runReplEval(req: ReplEvalRequest): Promise<ReplAnswer> {
  const { runtime, expression } = req;
  const bindings = req.bindings ?? {};
  const failed = (error: string, output = ''): ReplAnswer => ({ ok: false, output, error });
  if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
    return failed('bindings must be a plain JSON object (arrays and null are refused).');
  }

  const timeoutMs = req.timeoutMs === 0 ? 0 : (req.timeoutMs ?? DEFAULT_REPL_TIMEOUT_MS);
  const timedOut = `REPL ${runtime} timed out after ${timeoutMs}ms`;
  const aborted = `REPL ${runtime} aborted.`;
  let script: string;
  if (runtime === 'python') {
    script = buildPythonReplScript(expression, bindings);
  } else {
    const limit = new AbortController();
    const callOff = timeoutMs > 0 ? afterAwake(timeoutMs, () => limit.abort()) : undefined;
    try {
      const schema = typeof bindings['schema'] === 'string' ? bindings['schema'] : undefined;
      const code = await prepare(
        runtime === 'graphql' ? { runtime, expression, schema } : { runtime, expression },
        req.signal ? AbortSignal.any([req.signal, limit.signal]) : limit.signal,
      );
      if (typeof code !== 'string') return code;
      script = runtime === 'sql' ? buildSqlReplScript(code, bindings) : buildJsReplScript(code, bindings);
    } catch (err) {
      return failed(req.signal?.aborted ? aborted : limit.signal.aborted ? timedOut : err instanceof Error ? err.message : String(err));
    } finally {
      callOff?.();
    }
  }
  const cmd = runtime === 'python'
    ? ['python3', '-I', '-c', script]
    : ['bun', ...(runtime === 'sql' ? LEAVING_BUN_ARGS : OWN_BUN_ARGS), '-e', script];

  const needsOsContainment = Boolean(req.requireSandbox || req.isolateNetwork);
  const hasBackend = req.hasOsContainment
    ? req.hasOsContainment()
    : hasOsContainmentBackend();
  if (needsOsContainment && !hasBackend) {
    return failed(req.isolateNetwork
      ? 'Refused to execute REPL with isolateNetwork=true because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.'
      : 'Refused to execute REPL because OS sandbox containment (bwrap, seatbelt, or Landlock) is required but unavailable on this host.');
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
      runFromFile: runtime === 'python' ? pythonFromFile : bunFromFile,
      isOwnBun: runtime !== 'python',
      useBubblewrap: true,
      ...(req.requireSandbox ? { boundary: 'required' as const } : {}),
      ...(req.isolateNetwork ? { isolateNetwork: true } : {}),
      ...(timeoutMs > 0 ? { timeoutMs } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      longOutput: { shown: MAX_EXEC_OUTPUT_BYTES, folder: req.sessionFolder ? join(req.sessionFolder, 'tmp') : undefined },
    });
  } catch (err) {
    if (err instanceof ContainmentUnavailableError) return failed(err.message);
    throw err;
  }

  const out = [res.stdout.trimEnd(), ...(res.newFileNotes ?? [])].filter(Boolean).join('\n');
  const err = res.stderr.trimEnd();
  const combined = [out, err ? `[stderr]\n${err}` : ''].filter(Boolean).join('\n');
  if (res.timedOut || res.aborted) return failed(res.timedOut ? timedOut : aborted, combined);
  if (res.exitCode !== 0) {
    const reason = err || `REPL ${runtime} exited with code ${res.exitCode}`;
    return failed(res.outOfMemory ? `${reason}\n${OUT_OF_MEMORY}` : reason, out);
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
      const preview = firstChars(firstChars(expr.trimStart(), 1_000).replace(/\s+/g, ' ').trim(), 60);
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
