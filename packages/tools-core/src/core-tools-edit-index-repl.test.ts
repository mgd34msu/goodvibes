import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { createSystemOnePort, type JudgmentPort } from '@goodvibes/judgment';
import {
  applyEditHints,
  CodeIndexStore,
  collectUnknownParameters,
  computeSingleEdit,
  createBuiltinCoreTools,
  createHttpEmbeddingProvider,
  EmbeddingProviderRegistry,
  formatRepairs,
  loadSqliteVecOrFallback,
  nearestWindows,
  repairToolCall,
  resetSqliteVecLoaderCacheForTests,
  runReplEval,
  topKCosineSearch,
  zodToJsonSchema,
  type EmbeddingProvider,
  type JsonSchemaObject,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFixedJudgmentPort(
  answerQuestion: (
    key: string,
    question: Record<string, unknown>,
    state: unknown,
  ) =>
    | { readonly type: 'noul'; readonly noul: number }
    | { readonly type: 'choice'; readonly choice: string; readonly confidence: number; readonly probabilities: Record<string, number> },
): JudgmentPort {
  const stubFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      state?: unknown;
      questions?: Record<string, Record<string, unknown>>;
    };
    const answers: Record<string, unknown> = {};
    for (const [k, q] of Object.entries(parsed.questions ?? {})) {
      answers[k] = answerQuestion(k, q, parsed.state);
    }
    return new Response(
      JSON.stringify({
        model: 'test-model',
        answers,
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as unknown as typeof fetch;

  return createSystemOnePort({
    endpoint: {
      kind: 'local',
      baseURL: 'http://127.0.0.1:9',
      apiKey: '',
      authentication: 'none',
      adapter: 'system-one',
    },
    model: 'test-model',
    timeoutMs: 5_000,
    retry: {},
    fetch: stubFetch,
  });
}

describe('edit-match non-overlapping spans, CRLF nearestWindows, near_line ties, and TS in_class', () => {
  test('whitespace-normalized spans never overlap or corrupt adjacent replacements', async () => {
    const res = await computeSingleEdit('foo foo', {
      find: ' foo ',
      replace: 'BAR',
      occurrence: 'all',
      match: { mode: 'fuzzy' },
    });
    expect(res.status).toBe('applied');
    expect(res.replacements).toBe(2);
    expect(res.updatedContent).toBe('BARBAR');

    const spaced = await computeSingleEdit('  foo  foo  ', {
      find: ' foo ',
      replace: 'BAR',
      occurrence: 'all',
      match: { mode: 'fuzzy' },
    });
    expect(spaced.status).toBe('applied');
    expect(spaced.replacements).toBe(2);
    expect(spaced.updatedContent).toBe('BARBAR ');
  });

  test('nearestWindows and fuzzy_line preserve CRLF endings and trailing newline boundaries', async () => {
    const yesPort = makeFixedJudgmentPort(() => ({
      type: 'noul',
      noul: 0.99,
    }));

    // 1. Single-line CRLF edit without trailing newline must NOT eat \r
    const crlfSingle = 'line1\r\nconst result = oldValue;\r\nline3\r\n';
    const singleWin = nearestWindows(crlfSingle, 'const result = oldVal;', 1);
    expect(singleWin.length).toBe(1);
    expect(crlfSingle.slice(singleWin[0]!.startOffset, singleWin[0]!.endOffset)).toBe('const result = oldValue;');

    const singleEdit = await computeSingleEdit(
      crlfSingle,
      {
        find: 'const result = oldVal;',
        replace: 'const result = fixedValue;',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: yesPort },
    );
    expect(singleEdit.status).toBe('applied');
    expect(singleEdit.usedFallback).toBe('fuzzy_line');
    expect(singleEdit.updatedContent).toBe('line1\r\nconst result = fixedValue;\r\nline3\r\n');
    expect(singleEdit.updatedContent!.replace(/\r\n/g, '')).not.toContain('\n');

    // 2. Multi-line find ending with \n must NOT inflate window length or swallow adjacent line
    const lfMulti = 'const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n';
    const multiWin = nearestWindows(lfMulti, 'const alpha = 1;\nconst beta = 999;\n', 1);
    expect(multiWin.length).toBe(1);
    expect(multiWin[0]!.startLine).toBe(1);
    expect(multiWin[0]!.endLine).toBe(2);

    const lfEdit = await computeSingleEdit(
      lfMulti,
      {
        find: 'const alpha = 1;\nconst beta = 999;\n',
        replace: 'const alpha = 1;\nconst beta = 3;\n',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: yesPort },
    );
    expect(lfEdit.status).toBe('applied');
    expect(lfEdit.updatedContent).toBe('const alpha = 1;\nconst beta = 3;\nconst gamma = 3;\n');

    // 3. Same trailing-newline fuzzy edit on CRLF preserves CRLF and adjacent line
    const crlfMulti = 'const alpha = 1;\r\nconst beta = 2;\r\nconst gamma = 3;\r\n';
    const crlfMultiEdit = await computeSingleEdit(
      crlfMulti,
      {
        find: 'const alpha = 1;\nconst beta = 999;\n',
        replace: 'const alpha = 1;\nconst beta = 3;\n',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: yesPort },
    );
    expect(crlfMultiEdit.status).toBe('applied');
    expect(crlfMultiEdit.updatedContent).toBe('const alpha = 1;\r\nconst beta = 3;\r\nconst gamma = 3;\r\n');
  });

  test('applyEditHints near_line retains ties for ambiguity reporting and occurrence selection', async () => {
    const sameLineContent = 'header\nconst pair = foo + foo;\nfooter\n';
    const ambig = await computeSingleEdit(sameLineContent, {
      find: 'foo',
      replace: 'bar',
      hints: { near_line: 2 },
    });
    expect(ambig.status).toBe('ambiguous');

    const secondOcc = await computeSingleEdit(sameLineContent, {
      find: 'foo',
      replace: 'bar',
      hints: { near_line: 2 },
      occurrence: 2,
    });
    expect(secondOcc.status).toBe('applied');
    expect(secondOcc.updatedContent).toBe('header\nconst pair = foo + bar;\nfooter\n');

    const equidistantContent = 'const x = target;\nconst y = 0;\nconst z = target;\n';
    const equiAmbig = await computeSingleEdit(equidistantContent, {
      find: 'target',
      replace: 'next',
      hints: { near_line: 2 },
    });
    expect(equiAmbig.status).toBe('ambiguous');

    const spans = applyEditHints(
      equidistantContent,
      [
        { start: 10, end: 16, text: 'target' },
        { start: 41, end: 47, text: 'target' },
      ],
      { near_line: 2 },
    );
    expect(spans.length).toBe(2);
  });

  test('hints.in_class handles TypeScript generic object constraints and ignores comments/strings', async () => {
    const tsSource = [
      '// class Widget { const value = 1; }',
      'const doc = "class Widget { const value = 1; }";',
      'class Widget<T extends { id: string; meta: { tag: string } }> extends Base<{ ok: boolean }> implements Iface<{ n: number }> {',
      '  run() {',
      '    const value = 1;',
      '    return value;',
      '  }',
      '}',
      'class Other {',
      '  run() {',
      '    const value = 1;',
      '    return value;',
      '  }',
      '}',
    ].join('\n');

    const res = await computeSingleEdit(tsSource, {
      find: 'const value = 1;',
      replace: 'const value = 2;',
      hints: { in_class: 'Widget' },
    });
    expect(res.status).toBe('applied');
    expect(res.replacements).toBe(1);
    expect(res.updatedContent).toContain('  run() {\n    const value = 2;');
    expect(res.updatedContent).toContain('class Other {\n  run() {\n    const value = 1;');
    expect(res.updatedContent).toContain('// class Widget { const value = 1; }');
  });
});

describe('workspace dot-only path confinement in core read/write/edit tools', () => {
  test('write/read/edit reject dot-only and trailing-slash paths without creating temp files outside workspace', async () => {
    const parent = makeTempDir('gv-dotpath-parent-');
    try {
      const ws = join(parent, 'workspace');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'hello.txt'), 'hello\n', 'utf8');

      const tools = createBuiltinCoreTools();
      const readTool = tools.find((t) => t.name === 'read')!;
      const writeTool = tools.find((t) => t.name === 'write')!;
      const editTool = tools.find((t) => t.name === 'edit')!;
      const ctx = {
        workspaceRoot: ws,
        sessionId: 'dot-path-test',
        signal: new AbortController().signal,
      };

      const parentEntriesBefore = readdirSync(parent).sort();

      for (const badPath of ['.', './', './.', `${ws}/.`, `${ws}/./`, 'newdir/', 'newdir/.']) {
        const wRes = await writeTool.execute({ path: badPath, content: 'pwned' }, ctx);
        expect(wRes.ok).toBe(false);
        expect(wRes.error).toMatch(/directory/i);
      }

      // Critical invariant: no temp file may ever be created in dirname(workspaceRoot)
      const parentEntriesAfter = readdirSync(parent).sort();
      expect(parentEntriesAfter).toEqual(parentEntriesBefore);
      expect(dirname(ws)).toBe(parent);

      for (const dotPath of ['.', './', `${ws}/.`]) {
        const rRes = await readTool.execute({ path: dotPath }, ctx);
        expect(rRes.ok).toBe(false);
        expect(rRes.error).toMatch(/is a directory/i);
        expect(rRes.error).toContain('hello.txt');

        const eRes = await editTool.execute({ path: dotPath, oldText: 'a', newText: 'b' }, ctx);
        expect(eRes.ok).toBe(false);
        expect(eRes.error).toMatch(/directory/i);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('files with secrets the model sees as [REDACTED]', () => {
  test('keep their real values when the model writes or edits them, and stay as they are when it is not clear which value belongs where', async () => {
    const ws = makeTempDir('gv-hidden-');
    try {
      const file = join(ws, 'app.yml');
      const secret = ['Zq', 'pass', '1', 'wort'].join('');
      const code = 'const db = { password: config.dbPassword, token: getToken() };\n';
      const before = `prod:\n  password: ${secret}\nport: 1\n`;
      writeFileSync(file, before, 'utf8');
      writeFileSync(join(ws, 'db.ts'), code, 'utf8');
      const tools = createBuiltinCoreTools();
      const call = (name: string, input: unknown) =>
        tools.find((t) => t.name === name)!.execute(input, { workspaceRoot: ws, sessionId: 'hidden', signal: new AbortController().signal });

      expect((await call('read', { path: 'db.ts' })).output).toContain('password: config.dbPassword');
      expect((await call('read', { path: 'app.yml' })).output).not.toContain(secret);

      await call('write', { path: 'app.yml', content: '# app\nprod:\n  password: [REDACTED]\nport: 2\n' });
      expect(readFileSync(file, 'utf8')).toBe(`# app\nprod:\n  password: ${secret}\nport: 2\n`);

      await call('edit', { path: 'app.yml', target: '  password: [REDACTED]\nport: 2', replacement: '  password: [REDACTED]\n  user: app\nport: 3' });
      const after = `# app\nprod:\n  password: ${secret}\n  user: app\nport: 3\n`;
      expect(readFileSync(file, 'utf8')).toBe(after);

      const unclear = await call('write', { path: 'app.yml', content: 'a:\n  password: [REDACTED]\nb:\n  password: [REDACTED]\n' });
      expect(unclear.ok).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(after);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('GraphQL REPL bounded parsing, complexity limits, and abort handling', () => {
  test('rejects quadratic alias bombs, deep nesting, oversized schema SDL, and aborted signals fast', async () => {
    const ws = makeTempDir('gv-gql-bounds-');
    try {
      // 1. 20,000 repeated aliases (~100 KB) must abort immediately on maxTokens
      const aliasBomb = `{ ${'a: f '.repeat(20_000)} }`;
      const t0 = performance.now();
      const bombRes = await runReplEval({
        runtime: 'graphql',
        expression: aliasBomb,
        bindings: { schema: 'type Query { f: String }' },
        cwd: ws,
        workspaceRoot: ws,
      });
      const elapsedMs = performance.now() - t0;
      expect(bombRes.ok).toBe(false);
      expect(bombRes.error).toMatch(/tokens|selection/i);
      expect(elapsedMs).toBeLessThan(1_000);

      // 2. Selection count over MAX_GRAPHQL_SELECTIONS (within maxTokens) rejected before validation
      const manyAliases = `{ ${'a: f '.repeat(350)} }`;
      const selRes = await runReplEval({
        runtime: 'graphql',
        expression: manyAliases,
        bindings: { schema: 'type Query { f: String }' },
        cwd: ws,
        workspaceRoot: ws,
      });
      expect(selRes.ok).toBe(false);
      expect(selRes.error).toMatch(/selection count/i);

      // 3. Deep selection nesting rejected before print/validate
      const deepQuery = `{ ${'a { '.repeat(64)}f${' }'.repeat(64)} }`;
      const deepRes = await runReplEval({
        runtime: 'graphql',
        expression: deepQuery,
        bindings: { schema: 'type Query { f: String, a: Query }' },
        cwd: ws,
        workspaceRoot: ws,
      });
      expect(deepRes.ok).toBe(false);
      expect(deepRes.error).toMatch(/nesting depth/i);

      // 4. Oversized schema SDL rejected on maxTokens
      const hugeSchema = `type Query { ${Array.from({ length: 2_000 }, (_, i) => `f${i}: String`).join(' ')} }`;
      const schemaRes = await runReplEval({
        runtime: 'graphql',
        expression: '{ f0 }',
        bindings: { schema: hugeSchema },
        cwd: ws,
        workspaceRoot: ws,
      });
      expect(schemaRes.ok).toBe(false);
      expect(schemaRes.error).toMatch(/tokens/i);

      // 5. Pre-aborted signal returns immediately
      const ac = new AbortController();
      ac.abort(new Error('cancelled'));
      const abortRes = await runReplEval({
        runtime: 'graphql',
        expression: '{ ok }',
        cwd: ws,
        workspaceRoot: ws,
        signal: ac.signal,
      });
      expect(abortRes.ok).toBe(false);
      expect(abortRes.error).toMatch(/aborted/i);

      // 6. Normal valid query + schema succeeds cleanly
      const validRes = await runReplEval({
        runtime: 'graphql',
        expression: 'query Ping { ping }',
        bindings: { schema: 'type Query { ping: String }' },
        cwd: ws,
        workspaceRoot: ws,
      });
      expect(validRes.ok).toBe(true);
      expect(validRes.output).toContain('"valid": true');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('auto-repair cycle/depth guards, DAG preservation, redaction, and boolean cap', () => {
  test('survives cyclic and deeply nested schemas/args while repairing shared DAG siblings', async () => {
    const cyclicSchema: Record<string, unknown> = {
      type: 'object',
      properties: {
        count: { type: 'integer' },
      },
      additionalProperties: false,
    };
    (cyclicSchema['properties'] as Record<string, unknown>)['self'] = cyclicSchema;

    const cyclicArgs: Record<string, unknown> = { count: '42', extraTypo: 'x' };
    cyclicArgs['self'] = cyclicArgs;

    const p1 = formatRepairs('demo', cyclicArgs, cyclicSchema as JsonSchemaObject);
    expect(p1.args['count']).toBe(42);
    const hints = collectUnknownParameters('demo', p1.args, cyclicSchema as JsonSchemaObject);
    expect(hints.some((h) => h.includes('extraTypo'))).toBe(true);

    // Deep non-cyclic nesting (> 32) terminates safely without RangeError
    let deepSchema: Record<string, unknown> = { type: 'object', properties: { leaf: { type: 'integer' } } };
    let deepArgs: Record<string, unknown> = { leaf: '7' };
    for (let i = 0; i < 64; i += 1) {
      deepSchema = { type: 'object', properties: { child: deepSchema } };
      deepArgs = { child: deepArgs };
    }
    expect(() => formatRepairs('deep', deepArgs, deepSchema as JsonSchemaObject)).not.toThrow();

    // Shared DAG sibling schemas must BOTH be repaired (active-ancestor tracking, not global visited skip)
    const addressSchema: JsonSchemaObject = {
      type: 'object',
      properties: {
        zip_code: { type: 'integer' },
      },
      additionalProperties: false,
    };
    const dagSchema: JsonSchemaObject = {
      type: 'object',
      properties: {
        billing: addressSchema,
        shipping: addressSchema,
      },
      additionalProperties: false,
    };
    const dagRepaired = await repairToolCall(
      'order',
      {
        billing: { zipCode: '10001' },
        shipping: { zipCode: '94107' },
      },
      dagSchema,
    );
    expect((dagRepaired.args['billing'] as Record<string, unknown>)['zip_code']).toBe(10001);
    expect((dagRepaired.args['shipping'] as Record<string, unknown>)['zip_code']).toBe(94107);
  });

  test('redacts secret values in semantic boolean repairs and caps pendingBooleans LLM fanout', async () => {
    const secretVal = 'gv-test-bool-secret-value-887766';
    let calls = 0;
    const port = makeFixedJudgmentPort((_key, question) => {
      calls += 1;
      const criteria = (question['criteria'] ?? {}) as Record<string, unknown>;
      const labels = Object.keys(criteria);
      const probabilities: Record<string, number> = {};
      for (const l of labels) {
        probabilities[l] = l === 'true' ? 0.98 : 0.02 / Math.max(1, labels.length - 1);
      }
      return {
        type: 'choice',
        choice: 'true',
        confidence: 0.98,
        probabilities,
      };
    });

    const props: Record<string, JsonSchemaObject> = {};
    const rawArgs: Record<string, unknown> = {};
    for (let i = 0; i < 24; i += 1) {
      props[`flag_${i}`] = { type: 'boolean' };
      rawArgs[`flag_${i}`] = i === 0 ? `yes-${secretVal}` : 'yes';
    }
    const schema: JsonSchemaObject = { type: 'object', properties: props, additionalProperties: false };
    const res = await repairToolCall('flags', rawArgs, schema, {
      judgmentPort: port,
      secretValues: [secretVal],
    });

    expect(calls).toBe(16);
    expect(res.warnings.some((w) => w.includes('Skipped 8 additional semantic boolean coercion'))).toBe(true);
    expect(res.repairs.join('\n')).not.toContain(secretVal);
    expect(res.repairs[0]).toContain('[REDACTED');
  });
});

describe('zodToJsonSchema completeness and safety', () => {
  test('translates ZodDiscriminatedUnion, wrapped optionals, passthrough/catchall, ZodLiteral(null), and guards prototype keys', () => {
    const discUnion = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('read'), path: z.string() }),
      z.object({ kind: z.literal('delete'), id: z.number().int() }),
    ]);
    const duJson = zodToJsonSchema(discUnion);
    expect(Array.isArray(duJson['anyOf'])).toBe(true);
    expect((duJson['anyOf'] as unknown[]).length).toBe(2);

    const wrappedObj = z.object({
      requiredField: z.string(),
      optNullable: z.string().optional().nullable(),
      nullOptional: z.string().nullable().optional(),
      optRefined: z.string().optional().refine(() => true),
      defTransformed: z.string().default('hi').transform((v) => v.trim()),
      optReadonly: z.string().optional().readonly(),
      nullLit: z.literal(null),
      nullType: z.null(),
    });
    const wrappedJson = zodToJsonSchema(wrappedObj);
    expect(wrappedJson['required']).toEqual(['requiredField', 'nullLit', 'nullType']);
    const wrappedProps = wrappedJson['properties'] as Record<string, JsonSchemaObject>;
    expect(wrappedProps['nullLit']).toEqual({ type: 'null' });
    expect(wrappedProps['nullType']).toEqual({ type: 'null' });
    expect(wrappedJson['additionalProperties']).toBe(false);

    const passthroughJson = zodToJsonSchema(z.object({ a: z.string() }).passthrough());
    expect(passthroughJson['additionalProperties']).toBe(true);

    const catchallJson = zodToJsonSchema(z.object({ a: z.string() }).catchall(z.number()));
    expect(catchallJson['additionalProperties']).toEqual({ type: 'number' });

    const protoObj = z.object({ safe: z.string(), constructor: z.string(), prototype: z.string() });
    const protoJson = zodToJsonSchema(protoObj);
    const protoProps = protoJson['properties'] as Record<string, unknown>;
    expect(Object.hasOwn(protoProps, 'safe')).toBe(true);
    expect(Object.hasOwn(protoProps, 'constructor')).toBe(false);
    expect(Object.hasOwn(protoProps, 'prototype')).toBe(false);
  });
});

describe('CodeIndexStore, embeddings, and sqlite-vec-loader hardening', () => {
  test('indexSingleFile never deletes healthy indexed files on bogus .. traversal paths', async () => {
    const dir = makeTempDir('gv-idx-dotdot-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(join(ws, 'real'), { recursive: true });
      writeFileSync(join(ws, 'innocent.ts'), 'export function keepMeSafe() { return 42; }\n', 'utf8');
      writeFileSync(join(ws, 'other.ts'), 'export const other = 1;\n', 'utf8');
      symlinkSync(join(ws, 'real'), join(ws, 'symdir'));

      const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(dir, 'index.sqlite') });
      try {
        const rep = await store.buildFull();
        expect(rep.indexedFiles).toBe(2);
        expect(store.status().fileCount).toBe(2);

        expect(await store.indexSingleFile('other.ts/../innocent.ts')).toBe('skipped');
        expect(await store.indexSingleFile('nonexistent/../innocent.ts')).toBe('skipped');
        expect(await store.indexSingleFile('symdir/../innocent.ts')).toBe('skipped');

        // innocent.ts MUST still be indexed and searchable
        expect(store.status().fileCount).toBe(2);
        const searchRes = await store.search('keepMeSafe');
        expect(searchRes.hits.some((h) => h.path === 'innocent.ts')).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('searchLexical caps System One rerank fanout and search handles NaN/fractional limits safely', async () => {
    const dir = makeTempDir('gv-idx-rerank-cap-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      const bigPad = 'const padding = "' + 'x'.repeat(25_000) + '";\n';
      for (let i = 0; i < 30; i += 1) {
        writeFileSync(
          join(ws, `mod_${String(i).padStart(2, '0')}.ts`),
          `export function targetFn_${i}() {\n${bigPad}${bigPad}${bigPad}return ${i};\n}\n`,
          'utf8',
        );
      }

      const providerA: EmbeddingProvider = {
        id: 'prov-a',
        model: 'a-v1',
        dimensions: 8,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]),
      };
      const providerB: EmbeddingProvider = {
        id: 'prov-b',
        model: 'b-v1',
        dimensions: 8,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => [0, 1, 0, 0, 0, 0, 0, 0]),
      };
      const reg = new EmbeddingProviderRegistry(providerA);
      const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(dir, 'index.sqlite'), embeddings: reg });
      try {
        await store.buildFull();

        // L14: NaN, Infinity, fractional limits work cleanly in semantic mode
        const nanSem = await store.search('targetFn', { limit: Number.NaN });
        expect(nanSem.hits.length).toBeGreaterThan(0);
        const fracSem = await store.search('targetFn', { limit: 2.8 });
        expect(fracSem.hits.length).toBeLessThanOrEqual(2);
        const infSem = await store.search('targetFn', { limit: Number.POSITIVE_INFINITY });
        expect(infSem.hits.length).toBeGreaterThan(0);

        // Also test topKCosineSearch with NaN k directly
        const cosRes = topKCosineSearch([1, 0], [{ rowid: 1, embedding: new Uint8Array(new Float32Array([1, 0]).buffer) }], Number.NaN);
        expect(cosRes.length).toBe(1);

        // Switch provider to trigger lexical rerank path and verify bounded call count
        reg.register(providerB, true);
        let rerankCalls = 0;
        const rerankPort = makeFixedJudgmentPort(() => {
          rerankCalls += 1;
          return { type: 'noul', noul: 0.75 };
        });

        const lexRes = await store.search('targetFn', { limit: 25, judgmentPort: rerankPort });
        expect(lexRes.retrieval).toBe('lexical');
        expect(lexRes.hits.length).toBeLessThanOrEqual(25);
        expect(rerankCalls).toBeGreaterThan(0);
        expect(rerankCalls).toBeLessThanOrEqual(32);

        const nanLex = await store.search('targetFn', { limit: Number.NaN });
        expect(nanLex.retrieval).toBe('lexical');
        expect(nanLex.hits.length).toBeLessThanOrEqual(10);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('CodeIndexStore.open clears built_at on vector backend switch and closes db handle on init error', async () => {
    const dir = makeTempDir('gv-idx-open-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n', 'utf8');
      const dbPath = join(dir, 'index.sqlite');

      const store1 = new CodeIndexStore({ workspaceRoot: ws, dbPath });
      await store1.buildFull();
      expect(store1.hasCompletedBuild()).toBe(true);
      const originalBackend = store1.getVectorBackend();
      store1.close();

      // Simulate a persisted DB built under the opposite vector backend
      const rawDb = new Database(dbPath);
      const otherBackend = originalBackend === 'sqlite-vec' ? 'pure-ts-cosine' : 'sqlite-vec';
      rawDb.query('INSERT OR REPLACE INTO code_index_meta (key, value) VALUES (?, ?)').run('vector_backend', otherBackend);
      rawDb.close();

      const store2 = new CodeIndexStore({ workspaceRoot: ws, dbPath });
      try {
        expect(store2.status().chunkCount).toBe(0);
        expect(store2.status().storedEmbeddingSpace).toBeNull();
        expect(store2.hasCompletedBuild()).toBe(false);
      } finally {
        store2.close();
      }

      // Corrupt DB file throws cleanly during open() without leaking handle
      const badDbPath = join(dir, 'not-a-db.sqlite');
      writeFileSync(badDbPath, 'this is not a valid sqlite database file!', 'utf8');
      expect(() => new CodeIndexStore({ workspaceRoot: ws, dbPath: badDbPath })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('concurrent buildFull and indexSingleFile never mix embedding spaces or vector dimensions', async () => {
    const dir = makeTempDir('gv-idx-race-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'a.ts'), 'export function alpha() { return 1; }\n', 'utf8');
      writeFileSync(join(ws, 'b.ts'), 'export function beta() { return 2; }\n', 'utf8');

      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let enteredBuildEmbed!: () => void;
      const buildEmbedStarted = new Promise<void>((resolve) => {
        enteredBuildEmbed = resolve;
      });
      let firstCall = true;

      const provider16: EmbeddingProvider = {
        id: 'slow16',
        model: 'm16',
        dimensions: 16,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          if (firstCall) {
            firstCall = false;
            enteredBuildEmbed();
            await gate;
          }
          return texts.map(() => {
            const v = new Array<number>(16).fill(0);
            v[0] = 1;
            return v;
          });
        },
      };
      const provider8: EmbeddingProvider = {
        id: 'fast8',
        model: 'm8',
        dimensions: 8,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => [0, 1, 0, 0, 0, 0, 0, 0]),
      };

      const reg = new EmbeddingProviderRegistry(provider16);
      const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(dir, 'race.sqlite'), embeddings: reg });
      try {
        const buildPromise = store.buildFull();
        await buildEmbedStarted;

        // Switch provider mid-build and attempt concurrent indexSingleFile
        reg.register(provider8, true);
        const concurrentSingle = await store.indexSingleFile('b.ts');
        expect(concurrentSingle).toBe('skipped');

        releaseGate();
        const report = await buildPromise;
        expect(report.aborted).toBe(false);
        expect(report.embeddingSpace).toBe('slow16:m16:16');
        expect(store.status().storedEmbeddingSpace).toBe('slow16:m16:16');

        // Switch back to provider16 and confirm search succeeds without dimension mismatch
        reg.setActive('slow16');
        const searchRes = await store.search('alpha');
        expect(searchRes.retrieval).toBe('semantic');
        expect(searchRes.hits.length).toBeGreaterThan(0);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createHttpEmbeddingProvider redacts API keys straddling byte offset 240 before slicing', async () => {
    const secretKey = 'gv-embed-secret-key-straddling-boundary-9988776655';
    const bodyText = `${'A'.repeat(225)}${secretKey}${'Z'.repeat(80)}`;
    const provider = createHttpEmbeddingProvider({
      id: 'openai',
      baseUrl: 'https://embeddings.example.test/v1',
      model: 'text-embedding-3-small',
      apiKey: secretKey,
      fetchImpl: (async () => new Response(bodyText, { status: 400 })) as unknown as typeof fetch,
    });

    let errMsg = '';
    try {
      await provider.embedBatch(['hello']);
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain('Embedding HTTP 400');
    expect(errMsg).not.toContain(secretKey);
    expect(errMsg).not.toContain('gv-embed-secret');
  });

  test('loadSqliteVecOrFallback does not poison process-global cache on transient per-DB error', () => {
    resetSqliteVecLoaderCacheForTests();
    const transientDb = {
      loadExtension(): void {
        throw new Error('SQLITE_BUSY: database is locked');
      },
    } as unknown as Database;

    expect(loadSqliteVecOrFallback(transientDb)).toBe('pure-ts-cosine');

    // A second DB must still be attempted (proving platformRefusal was NOT poisoned)
    let secondAttempted = false;
    const probeDb = {
      loadExtension(): void {
        secondAttempted = true;
        throw new Error('SQLITE_BUSY: database is locked');
      },
    } as unknown as Database;
    expect(loadSqliteVecOrFallback(probeDb)).toBe('pure-ts-cosine');
    expect(secondAttempted).toBe(true);

    // Real DB after transient error behaves normally
    const realDb = new Database(':memory:');
    try {
      const backend = loadSqliteVecOrFallback(realDb);
      expect(backend === 'sqlite-vec' || backend === 'pure-ts-cosine').toBe(true);
    } finally {
      realDb.close();
      resetSqliteVecLoaderCacheForTests();
    }
  });
});
