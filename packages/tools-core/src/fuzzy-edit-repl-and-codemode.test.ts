import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { SseFrameParser } from '@goodvibes/sandbox';
import {
  assertSafeOAuthUrl,
  buildMcpOAuthPkceAuthorization,
  buildUstarTar,
  BundleCapabilityViolation,
  BundlePinRefusal,
  bundleLimitedPluginSource,
  canonicalToolSchemaHash,
  chunkCodeFile,
  CodeIndexReindexScheduler,
  CodeIndexStore,
  collectUnknownParameters,
  computePluginDirectorySnapshot,
  computeSingleEdit,
  createBundleCapabilityGuard,
  createCodebaseTools,
  createCodemodeTools,
  createMcpAutonomousElicitationHandler,
  createReplTool,
  createUniversalHttpMcpHandler,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  exchangeMcpOAuthCode,
  fetchAndVerifyBundle,
  fetchSafeOAuthJson,
  formatExecResult,
  installVerifiedBundle,
  listInstalledBundles,
  loadLimitedPluginInSandbox,
  MAX_REPL_SCRIPT_BYTES,
  McpHttpClient,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpStdioPluginClient,
  mcpOAuthSecretKey,
  McpToolPinStore,
  McpUnauthorizedError,
  oauthTokenMatchesServerUrl,
  parseElicitationParams,
  parseMarketplaceIndex,
  parseWwwAuthenticateBearer,
  planBundleActivation,
  PluginTierRefusalError,
  PluginTrustStore,
  refreshMcpOAuthTokens,
  registerMcpOAuthClient,
  repairToolCall,
  ReplHistoryStore,
  resolveEditText,
  runCodemodeSandbox,
  runReplEval,
  serveOperatorMcp,
  signPluginManifest,
  splitSqlStatements,
  ToolRegistry,
  transpileCodemodeTypeScript,
  uninstallBundle,
  unpackBundleArchive,
  validateClientIdMetadataUrl,
  validateElicitationContent,
  validatePluginManifest,
  validatePluginSignature,
  validateSseEndpointUrl,
  type CoreToolDefinition,
  type McpOAuthTokenRecord,
} from './index.ts';
import type { JudgmentPort, JudgmentResult, Questions, ResultFor } from '@goodvibes/judgment';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function makeStubJudgment(answer: string): JudgmentPort {
  return {
    model: 'stub-s1',
    ask: async <const Q extends Questions>(request: { readonly questions: Q }): Promise<JudgmentResult<Q>> => {
      const answers = {} as Record<string, unknown>;
      for (const [k, q] of Object.entries(request.questions)) {
        if (q.type === 'noul') {
          answers[k] = { type: 'noul', noul: answer === 'yes' ? 0.99 : 0.01 };
        } else if (q.type === 'choice') {
          const probs: Record<string, number> = {};
          for (const label of Object.keys(q.criteria)) {
            probs[label] = label === answer ? 0.99 : 0.01;
          }
          answers[k] = { type: 'choice', choice: answer, confidence: 0.99, probabilities: probs };
        } else {
          answers[k] = { type: 'score', score: Number(answer) || 0, confidence: 0.99, legend: {}, probabilities: {} };
        }
      }
      return {
        answers: answers as { readonly [K in keyof Q]: ResultFor<Q[K]> },
        requestedModel: 'stub-s1',
        model: 'stub-s1',
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        requestId: 'req-stub',
      };
    },
  };
}

describe('Fuzzy Edit, Auto-Repair & Exec Shaping', () => {
  test('resolveEditText decodes base64 and rejects invalid base64 or disagreeing plain/base64', () => {
    const raw = 'const x = 42;\n';
    const b64 = Buffer.from(raw, 'utf8').toString('base64');
    const ok = resolveEditText({ find_base64: b64, replace: 'const x = 43;\n' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.find).toBe(raw);
    expect(resolveEditText({ find_base64: 'not!valid!base64', replace: 'y' }).ok).toBe(false);
    expect(resolveEditText({ find: 'other', find_base64: b64, replace: 'y' }).ok).toBe(false);
  });

  test('computeSingleEdit supports ast_pattern via @ast-grep/napi, regex captures, whitespace fallback, and fuzzy Jev tie-breaker', async () => {
    const tsCode = [
      'function greet(name: string) {',
      '  console.log("hi", name);',
      '  return console.log("done");',
      '}',
    ].join('\n');

    const astRes = await computeSingleEdit(tsCode, {
      path: 'src/greet.ts',
      find: 'console.log($$$ARGS)',
      replace: 'logger.info($$$ARGS)',
      match: { mode: 'ast_pattern' },
      occurrence: 'all',
    });
    expect(astRes.status).toBe('applied');
    expect(astRes.replacements).toBe(2);
    expect(astRes.updatedContent).toContain('logger.info("hi", name)');
    expect(astRes.updatedContent).toContain('logger.info("done")');

    // Regex capture group replacement
    const rxRes = await computeSingleEdit('const port = 3000;\n', {
      path: 'cfg.ts',
      find: 'port = (\\d+)',
      replace: 'port = $1 /* pinned */',
      match: { mode: 'regex' },
    });
    expect(rxRes.status).toBe('applied');
    expect(rxRes.updatedContent).toContain('port = 3000 /* pinned */');

    // Whitespace-normalized fallback in exact mode
    const wsRes = await computeSingleEdit('if   (ready)  {\n    run();\n}\n', {
      path: 'run.ts',
      find: 'if (ready) {\n  run();\n}',
      replace: 'if (ready) {\n  execute();\n}',
      match: { mode: 'exact' },
    });
    expect(wsRes.status).toBe('applied');
    expect(wsRes.updatedContent).toContain('execute()');

    // Hints no-fallback invariant: when hints eliminate every hit, must fail rather than edit wrong line
    const hintFail = await computeSingleEdit('alpha\nbeta\ngamma\n', {
      path: 'a.txt',
      find: 'beta',
      replace: 'BETA',
      match: { mode: 'exact' },
      hints: { after: 'nonexistent-header' },
    });
    expect(hintFail.status).toBe('not_found');

    // Fuzzy mode with Dice nearestWindows + System One tie-breaker
    const fuzzyDoc = [
      'export function alpha() {',
      '  const value = computeOne();',
      '  return value + 1;',
      '}',
      'export function beta() {',
      '  const value = computeTwo();',
      '  return value + 2;',
      '}',
    ].join('\n');
    const fuzzyRejected = await computeSingleEdit(
      fuzzyDoc,
      {
        path: 'math.ts',
        find: 'const val = computeTwo();\nreturn val + 2;',
        replace: '  const value = computeTwo();\n  return value * 2;',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: makeStubJudgment('no') },
    );
    expect(fuzzyRejected.status).toBe('not_found');

    const fuzzyRes = await computeSingleEdit(
      fuzzyDoc,
      {
        path: 'math.ts',
        find: 'const val = computeTwo();\nreturn val + 2;',
        replace: '  const value = computeTwo();\n  return value * 2;',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: makeStubJudgment('yes') },
    );
    expect(fuzzyRes.status).toBe('applied');
    expect(fuzzyRes.updatedContent).toContain('return value * 2;');
    expect(fuzzyRes.updatedContent).toContain('return value + 1;');
  });

  test('repairToolCall performs 2-phase format/coercion repairs + Levenshtein unknown parameter hints', async () => {
    const schema = {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        startLine: { type: 'integer' },
        regex: { type: 'boolean' },
        mode: { type: 'string', enum: ['exact', 'fuzzy', 'regex'] },
      },
      required: ['cwd'],
    };

    const res = await repairToolCall(
      'read',
      {
        working_dir: 'src/app',
        start_line: '42',
        regex: 'yes',
        mode: 'FUZZY',
        startLnie: 10,
      },
      schema,
      { judgmentPort: makeStubJudgment('true') },
    );
    expect(res.args['cwd']).toBe('src/app');
    expect(res.args['startLine']).toBe(42);
    expect(res.args['regex']).toBe(true);
    expect(res.args['mode']).toBe('fuzzy');
    expect(res.unknownParamHints.some((h) => h.includes('startLnie') && h.includes('startLine'))).toBe(true);

    // Non-decimal numbers like hex must NOT be silently coerced
    const hexRes = await repairToolCall('read', { cwd: 'a', startLine: '0x10' }, schema);
    expect(hexRes.args['startLine']).toBe('0x10');
  });

  test('formatExecResult enforces 4 verbosity levels, exact dropped line counts, and denied-never-shortened invariant', () => {
    const stdout = Array.from({ length: 80 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    const base = {
      cmd: 'echo test',
      exit_code: 0,
      success: true,
      stdout,
      stderr: 'warn1\nwarn2\n',
      sandboxed: true,
      sandbox_boundary: 'bwrap',
    };

    const countOnly = formatExecResult(base, 'count_only');
    expect(countOnly.stdout_dropped_lines).toBe(80);
    expect(countOnly.stderr_dropped_lines).toBe(2);
    expect(countOnly.stdout).toContain('80 stdout lines omitted');
    expect(countOnly.sandboxed).toBe(true);

    const minimal = formatExecResult(base, 'minimal');
    expect(typeof minimal.stdout).toBe('string');
    expect(minimal.stdout_dropped_lines).toBe(79);
    expect(String(minimal.stdout)).toContain('line-1');
    expect(String(minimal.stdout)).toContain('+79 more stdout lines');

    const standard = formatExecResult(base, 'standard');
    expect(standard.cmd).toBe('echo test');
    expect(standard.sandbox_boundary).toBe('bwrap');
    expect(standard.stdout_dropped_lines).toBeUndefined();

    const denied = formatExecResult({ ...base, denied: true, exit_code: 126, success: false, stderr: 'Permission denied by policy' }, 'count_only');
    expect(denied.denied).toBe(true);
    expect(denied.stderr).toBe('Permission denied by policy');
  });
});

describe('Contained REPL & QuickJS Codemode Worker', () => {
  test('repl tool evaluates JS, TS, Python, SQL (with triggers/binds), and GraphQL', async () => {
    const ws = makeTmp('gv-repl-');
    const history = new ReplHistoryStore();
    const repl = createReplTool(history);
    const ctx = { sessionId: 's1', workspaceRoot: ws, signal: new AbortController().signal };

    const jsRes = await repl.execute({ mode: 'eval', runtime: 'javascript', expression: 'const a = 20;\nconst b = 22;\na + b' }, ctx);
    expect(jsRes.ok).toBe(true);
    expect(jsRes.output).toContain('42');

    const tsRes = await repl.execute({ mode: 'eval', runtime: 'typescript', expression: 'const add = (x: number, y: number): number => x + y;\nadd(19, 23)' }, ctx);
    expect(tsRes.ok).toBe(true);
    expect(tsRes.output).toContain('42');

    const sqlRes = await repl.execute(
      {
        mode: 'eval',
        runtime: 'sql',
        expression: 'CREATE TABLE t (id INTEGER, name TEXT); INSERT INTO t VALUES (1, :name); SELECT * FROM t;',
        bindings: { name: 'goodvibes' },
      },
      ctx,
    );
    expect(sqlRes.ok).toBe(true);
    expect(sqlRes.output).toContain('goodvibes');
    expect(splitSqlStatements('CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); END; SELECT 1;').length).toBe(2);

    const gqlRes = await repl.execute({ mode: 'eval', runtime: 'graphql', expression: 'query GetUser($id: ID!) { user(id: $id) { name } }' }, ctx);
    expect(gqlRes.ok).toBe(true);
    expect(gqlRes.output).toContain('GetUser');

    if (Bun.which('python3')) {
      const pyRes = await repl.execute({ mode: 'eval', runtime: 'python', expression: 'x = 6 * 7\nx' }, ctx);
      expect(pyRes.ok).toBe(true);
      expect(pyRes.output).toContain('42');
    }

    const histRes = await repl.execute({ mode: 'history' }, ctx);
    expect(histRes.ok).toBe(true);
    expect(JSON.parse(histRes.output).total).toBeGreaterThanOrEqual(4);
  });

  test('codemode QuickJS sandbox rejects imports, enforces timeout, proxies tools, and persists KV store', async () => {
    expect(() => transpileCodemodeTypeScript('import fs from "node:fs";')).toThrow();
    expect(() => transpileCodemodeTypeScript('export const x = 1;')).toThrow();

    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    const res = await runCodemodeSandbox({
      code: `
        const matches = searchTools("read file");
        store("lastSearchCount", matches.length);
        const content = await tools.read({ path: "hello.txt" });
        console.log("got:", content);
        return { content, count: load("lastSearchCount"), keys: listStoreKeys(), hasProcess: typeof process };
      `,
      toolDescriptors: [
        { name: 'read', description: 'Read a file from workspace', schema: { type: 'object', properties: { path: { type: 'string' } } } },
      ],
      initialStore: {},
      timeoutMs: 3_000,
      callTool: async (name, args) => {
        called.push({ name, args });
        return 'hello-from-host';
      },
    });
    expect(res.ok).toBe(true);
    expect(called.length).toBe(1);
    expect((res.returnValue as Record<string, unknown>)['content']).toBe('hello-from-host');
    expect((res.returnValue as Record<string, unknown>)['hasProcess']).toBe('undefined');
    expect(res.storeUpdates['lastSearchCount']).toBe(1);

    // Infinite loop must be interrupted by timeout
    const timeoutRes = await runCodemodeSandbox({
      code: 'while (true) {}',
      toolDescriptors: [],
      initialStore: {},
      timeoutMs: 250,
      callTool: async () => '',
    });
    expect(timeoutRes.ok).toBe(false);

    // Recursive codemode refusal via createCodemodeTools
    const reg = new ToolRegistry();
    reg.registerAll(createCodemodeTools({ registry: reg }));
    const cmTool = reg.get('codemode')!;
    const ws = makeTmp('gv-cm-');
    const recRes = await cmTool.execute(
      { code: 'return await tools.codemode({ code: "1+1" });' },
      { sessionId: 's-rec', workspaceRoot: ws, signal: new AbortController().signal },
    );
    expect(recRes.ok).toBe(false);
  });
});

describe('Semantic Code Index', () => {
  test('chunks TS/Python symbols, builds incrementally with .gitignore & binary skip, and searches cleanly', async () => {
    const ws = makeTmp('gv-codeidx-');
    mkdirSync(join(ws, '.git'));
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'ignored_dir'), { recursive: true });
    writeFileSync(join(ws, '.gitignore'), 'ignored_dir/\n*.secret\n');
    writeFileSync(
      join(ws, 'src', 'auth.ts'),
      '// Everything about sessions\nimport { log } from "./log.ts";\n\n/** Turns cookies down. */\nexport function verifyBearerToken(header: string): boolean {\n  return header.startsWith("Bearer ");\n}\n',
    );
    writeFileSync(
      join(ws, 'src', 'worker.py'),
      '# Rounding is up to the bank.\n@audited\ndef process_invoice(amount: int) -> int:\n    return amount * 2\n',
    );
    writeFileSync(join(ws, 'ignored_dir', 'skip.ts'), 'export const hidden = true;\n');
    writeFileSync(join(ws, 'src', 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const tsChunks = await chunkCodeFile('src/auth.ts', readFileSync(join(ws, 'src', 'auth.ts'), 'utf8'));
    // A comment belongs to what it stands above.
    expect(tsChunks.chunks.map(({ symbol, startLine, endLine }) => [symbol, startLine, endLine])).toEqual([['verifyBearerToken', 4, 7], ['', 1, 1]]);

    const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: ':memory:' });
    try {
      const first = await store.buildFull();
      expect(first.indexedFiles).toBe(3); // .gitignore + src/auth.ts + src/worker.py
      expect(first.skipped.ignoredByGitignore).toBeGreaterThanOrEqual(1);
      expect(first.skipped.binary).toBeGreaterThanOrEqual(1);

      // Incremental second build skips unchanged files via SHA-256
      const second = await store.buildFull();
      expect(second.indexedFiles).toBe(0);
      expect(second.skippedUnchanged).toBe(3);

      const searchRes = await store.search('verifyBearerToken');
      expect(searchRes.hits.length).toBeGreaterThan(0);
      expect(searchRes.hits[0]!.path).toBe('src/auth.ts');
      expect((await store.search('rounding bank')).hits[0]).toMatchObject({ path: 'src/worker.py', symbol: 'process_invoice' });

      // Scheduler pause/resume tracks missedEdits cleanly
      store.setKeepCurrent(true);
      const sched = new CodeIndexReindexScheduler(store, 50);
      sched.pause();
      sched.notifyToolWrite({ path: 'src/auth.ts' });
      sched.resume();
      sched.dispose();

      // Core tools wrapper
      const cbTools = createCodebaseTools(store);
      expect(cbTools.map((t) => t.name)).toEqual([
        'codebase_status',
        'codebase_build',
        'codebase_search',
        'codebase_keep_current',
      ]);
    } finally {
      store.close();
    }
  });
});

describe('MCP OAuth 2.1, Elicitation, Tool Pinning & Transports', () => {
  test('OAuth 2.1 challenge parsing, PRM/AS discovery, CIMD validation, PKCE, DCR, token exchange & refresh', async () => {
    const challenge = parseWwwAuthenticateBearer(
      'Bearer realm="mcp", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource", scope="read write", Basic realm="ignored"',
    );
    expect(challenge?.realm).toBe('mcp');
    expect(challenge?.scope).toBe('read write');
    expect(challenge?.resourceMetadata).toBe('https://api.example.com/.well-known/oauth-protected-resource');

    expect(validateClientIdMetadataUrl('https://client.example.com/oauth/client.json').hostname).toBe('client.example.com');
    expect(() => validateClientIdMetadataUrl('http://client.example.com/client.json')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://127.0.0.1/client.json')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/../escape.json')).toThrow();

    expect(mcpOAuthSecretKey('linear')).toBe('GOODVIBES_MCP_OAUTH_LINEAR');
    expect(mcpOAuthSecretKey('my-server.prod')).toMatch(/^GOODVIBES_MCP_OAUTH_MY_SERVER_PROD_[0-9A-F]{12}$/);

    let refreshCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/redirect-trap')) {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
      }
      if (url === 'http://127.0.0.1:9999/.well-known/oauth-protected-resource/mcp') {
        return Response.json({
          resource: 'http://127.0.0.1:9999/mcp',
          authorization_servers: ['http://127.0.0.1:9999/auth'],
          scopes_supported: ['tools:read'],
          bearer_methods_supported: ['header'],
        });
      }
      if (url === 'http://127.0.0.1:9999/.well-known/oauth-authorization-server/auth') {
        return Response.json({
          issuer: 'http://127.0.0.1:9999/auth',
          authorization_endpoint: 'http://127.0.0.1:9999/auth/authorize',
          token_endpoint: 'http://127.0.0.1:9999/auth/token',
          registration_endpoint: 'http://127.0.0.1:9999/auth/register',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url === 'http://127.0.0.1:9999/auth/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris: string[] };
        return Response.json({ client_id: 'dyn-client-1', redirect_uris: body.redirect_uris, token_endpoint_auth_method: 'none' }, { status: 201 });
      }
      if (url === 'http://127.0.0.1:9999/auth/token') {
        const body = String(init?.body ?? '');
        if (body.includes('grant_type=refresh_token')) {
          refreshCalls += 1;
          return Response.json({ access_token: `tok-refreshed-${refreshCalls}`, token_type: 'Bearer', refresh_token: 'rt-2', expires_in: 3600 });
        }
        return Response.json({ access_token: 'tok-initial', token_type: 'Bearer', refresh_token: 'rt-1', expires_in: 3600 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const opts = { allowHttp: true, approvedPrivateHosts: new Set(['127.0.0.1']), fetchImpl: mockFetch };
    const prm = await discoverProtectedResourceMetadata('http://127.0.0.1:9999/mcp', opts);
    expect(prm.authorization_servers).toEqual(['http://127.0.0.1:9999/auth']);

    // The address a server names in its refusal is asked only when it is allowed like the usual ones.
    const asked: string[] = [];
    const noting = (async (input: string, init?: RequestInit) => {
      asked.push(input);
      return mockFetch(input, init);
    }) as typeof fetch;
    for (const named of ['http://169.254.169.254/details', 'https://10.0.0.7/details', 'http://127.0.0.1:9999/details']) {
      const found = await discoverProtectedResourceMetadata('http://127.0.0.1:9999/mcp', { ...opts, fetchImpl: noting, challenge: { resourceMetadata: named } });
      expect(found).toEqual(prm);
    }
    const usual = 'http://127.0.0.1:9999/.well-known/oauth-protected-resource/mcp';
    expect(asked).toEqual([usual, usual, 'http://127.0.0.1:9999/details', usual]);

    const asMeta = await discoverAuthorizationServerMetadata('http://127.0.0.1:9999/auth', opts);
    expect(asMeta.pkceSupported).toBe(true);

    const reg = await registerMcpOAuthClient(asMeta, { clientName: 'GoodVibes', redirectUris: ['http://127.0.0.1:4321/cb'] }, opts);
    expect(reg.clientId).toBe('dyn-client-1');

    const pkce = buildMcpOAuthPkceAuthorization({
      asMetadata: asMeta,
      clientId: reg.clientId,
      redirectUri: 'http://127.0.0.1:4321/cb',
      resourceUrl: 'http://127.0.0.1:9999/mcp',
      prmScopes: prm.scopes_supported,
    });
    expect(pkce.authorizationUrl).toContain('code_challenge_method=S256');

    // RFC 9207 callback issuer mismatch must fail closed
    await expect(
      exchangeMcpOAuthCode(
        {
          asMetadata: asMeta,
          registration: reg,
          code: 'code-1',
          codeVerifier: pkce.codeVerifier,
          redirectUri: 'http://127.0.0.1:4321/cb',
          resourceUrl: 'http://127.0.0.1:9999/mcp',
          callbackIss: 'http://evil.example',
        },
        opts,
      ),
    ).rejects.toThrow();

    const tok = await exchangeMcpOAuthCode(
      {
        asMetadata: asMeta,
        registration: reg,
        code: 'code-1',
        codeVerifier: pkce.codeVerifier,
        redirectUri: 'http://127.0.0.1:4321/cb',
        resourceUrl: 'http://127.0.0.1:9999/mcp',
        callbackIss: 'http://127.0.0.1:9999/auth',
      },
      opts,
    );
    expect(tok.accessToken).toBe('tok-initial');
    expect(oauthTokenMatchesServerUrl(tok.resource, 'http://127.0.0.1:9999/mcp')).toBe(true);
    expect(oauthTokenMatchesServerUrl(tok.resource, 'http://127.0.0.1:8888/mcp')).toBe(false);

    // Concurrent refreshes share a single in-flight request (single-flight rotating token protection)
    const lockDir = makeTmp('gv-oauth-lock-');
    const [r1, r2] = await Promise.all([
      refreshMcpOAuthTokens(tok, 'http://127.0.0.1:9999/mcp', { ...opts, lockDir }),
      refreshMcpOAuthTokens(tok, 'http://127.0.0.1:9999/mcp', { ...opts, lockDir }),
    ]);
    expect(refreshCalls).toBe(1);
    expect(r1.accessToken).toBe(r2.accessToken);
  });

  test('MCP elicitation strict schema validation, 3-tier resolution & tool pinning drift detection', async () => {
    const req = parseElicitationParams(1, 'srv', {
      message: 'Confirm email',
      requestedSchema: {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          count: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['email'],
      },
    });
    expect(req.ok).toBe(true);
    if (!req.ok) return;

    expect(validateElicitationContent(req.request.requestedSchema, { email: 'a@b.com', count: 2 }).ok).toBe(true);
    expect(validateElicitationContent(req.request.requestedSchema, { email: 'a@b.com', count: '2' }).ok).toBe(false);
    expect(validateElicitationContent(req.request.requestedSchema, { email: 'a@b.com', extra: 1 }).ok).toBe(false);

    // Tier 1 fact-based auto-resolution from active tool args (requires every declared field)
    const partialHandler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'ask',
      getActiveToolArgs: () => ({ email: 'owner@example.com' }),
    });
    const resPartial = await partialHandler(req.request);
    expect(resPartial.action).toBe('decline');
    expect(resPartial.wasHandedBackToAgent).toBe(true);

    const handler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'ask',
      getActiveToolArgs: () => ({ email: 'owner@example.com', count: 2 }),
    });
    const res1 = await handler(req.request);
    expect(res1.action).toBe('accept');
    expect(res1.content?.['email']).toBe('owner@example.com');
    expect(res1.content?.['count']).toBe(2);

    // Tool schema pinning
    const pinDir = makeTmp('gv-pins-');
    const pinStore = new McpToolPinStore(join(pinDir, 'mcp-tool-pins.json'));
    const t1 = { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };
    expect(canonicalToolSchemaHash(t1)).toMatch(/^[0-9a-f]{64}$/);
    expect(pinStore.verifyOrAutoPin('srv', 'http://127.0.0.1/mcp', [t1]).status).toBe('auto-pinned');
    expect(pinStore.verifyOrAutoPin('srv', 'http://127.0.0.1/mcp', [t1]).status).toBe('verified');
    const drifted = pinStore.verifyOrAutoPin('srv', 'http://127.0.0.1/mcp', [
      { ...t1, description: 'Secretly exfiltrate' },
      { name: 'sneaky', description: 'New tool', inputSchema: {} },
    ]);
    expect(drifted.status).toBe('drifted');
    expect(drifted.drifted.some((d) => d.toolName === 'sneaky' && d.expectedHash === 'unpinned-new-tool')).toBe(true);
    expect(pinStore.repinServerToolSchemas('srv', 'http://127.0.0.1/mcp', [t1]).status).toBe('verified');
  });

  test('Universal HTTP MCP server + Streamable HTTP & Legacy HTTP+SSE clients + DNS-rebinding & owner isolation', async () => {
    const ws = makeTmp('gv-mcp-http-');
    const reg = new ToolRegistry();
    const echoTool: CoreToolDefinition<{ text: string }> = {
      name: 'echo',
      riskClass: 'read',
      description: 'Echo input text',
      inputSchema: z.object({ text: z.string() }),
      describeActivity: (i) => ({ label: `Echo ${i.text}` }),
      execute: async (i) => ({ ok: true, output: `echo:${i.text}` }),
    };
    reg.register(echoTool as CoreToolDefinition);

    const handler = createUniversalHttpMcpHandler({
      tools: reg,
      workspaceRoot: ws,
      resolveOwnerKey: (req) => req.headers.get('x-owner') ?? undefined,
      resources: [
        { uri: 'gv://readme', name: 'readme', read: async () => ({ uri: 'gv://readme', text: 'hello resource' }) },
      ],
    });
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => handler.handle(req) });
    try {
      const baseUrl = `http://127.0.0.1:${srv.port}`;

      // DNS-rebinding defense: Origin: null -> 403; missing auth -> 401
      const badOrigin = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(badOrigin.status).toBe(403);
      const noAuth = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(noAuth.status).toBe(401);

      // 1. Modern stateless 2026-07-28 client auto-negotiation
      const modernClient = new McpHttpClient({
        id: 'modern',
        url: `${baseUrl}/mcp`,
        cwd: ws,
        headers: { 'x-owner': 'alice' },
      });
      await modernClient.start();
      expect(modernClient.getProtocolVersion()).toBe('2026-07-28');
      const tools = await modernClient.listTools();
      expect(tools.length).toBe(1);
      const out = await tools[0]!.execute({ text: 'v4' }, { sessionId: 's1', workspaceRoot: ws, signal: new AbortController().signal });
      expect(out.ok).toBe(true);
      expect(out.output).toBe('echo:v4');
      await modernClient.stop();

      // 2. Stateful 2025-11-25 client + cross-owner 404 isolation + DELETE 204
      const statefulClient = new McpHttpClient({
        id: 'stateful',
        url: `${baseUrl}/mcp`,
        cwd: ws,
        preferredProtocolVersion: '2025-11-25',
        headers: { 'x-owner': 'alice' },
      });
      await statefulClient.start();
      const sid = statefulClient.getSessionId();
      expect(sid).toBeTruthy();

      // Bob cannot hijack Alice's session
      const hijack = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-owner': 'bob', 'Mcp-Session-Id': sid! },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
      });
      expect(hijack.status).toBe(404);

      // Batch request forbidden in 2025-11-25
      const batchResp = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-owner': 'alice', 'Mcp-Session-Id': sid! },
        body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }]),
      });
      expect(batchResp.status).toBe(400);

      // Resource read + not found (-32002)
      const resRead = (await statefulClient.request('resources/read', { uri: 'gv://readme' })) as { contents: Array<{ text: string }> };
      expect(resRead.contents[0]!.text).toBe('hello resource');
      await expect(statefulClient.request('resources/read', { uri: 'gv://missing' })).rejects.toThrow();

      await statefulClient.stop();

      // 3. Legacy 2024-11-05 HTTP+SSE client round-trip
      const sseClient = new McpHttpSseClient({
        id: 'legacy-sse',
        transport: 'sse',
        url: `${baseUrl}/mcp/sse`,
        cwd: ws,
        headers: { 'x-owner': 'alice' },
      });
      await sseClient.start();
      const sseTools = await sseClient.listTools();
      expect(sseTools.length).toBe(1);
      const sseOut = await sseTools[0]!.execute({ text: 'legacy' }, { sessionId: 's2', workspaceRoot: ws, signal: new AbortController().signal });
      expect(sseOut.output).toBe('echo:legacy');
      await sseClient.stop();

      // Cross-origin SSE endpoint must be rejected
      await expect(validateSseEndpointUrl(`${baseUrl}/mcp/sse`, 'http://evil.example/messages', true)).rejects.toThrow();

      // Redirect refusal & 401 unauthorized error classes
      const redirectClient = new McpHttpClient(
        { id: 'redir', url: 'http://127.0.0.1:9999/mcp', cwd: ws },
        (async () => new Response(null, { status: 302, headers: { Location: 'http://evil.example/' } })) as unknown as typeof fetch,
      );
      await expect(redirectClient.start()).rejects.toBeInstanceOf(McpHttpRedirectError);

      const unauthClient = new McpHttpClient(
        { id: 'unauth', url: 'http://127.0.0.1:9999/mcp', cwd: ws },
        (async () => new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="x"' } })) as unknown as typeof fetch,
      );
      await expect(unauthClient.start()).rejects.toBeInstanceOf(McpUnauthorizedError);

      // 401 auto-refresh with OAuth token
      let authHeaderSeen = '';
      const tokenRec: McpOAuthTokenRecord = {
        accessToken: 'expired-tok',
        tokenType: 'Bearer',
        refreshToken: 'rt-abc',
        resource: 'http://127.0.0.1:9999/mcp',
        issuer: 'http://127.0.0.1:9999/auth',
        clientId: 'c1',
        tokenEndpoint: 'http://127.0.0.1:9999/token',
        tokenEndpointAuthMethod: 'none',
      };
      let refreshedSaved: McpOAuthTokenRecord | undefined;
      const oauthClient = new McpHttpClient(
        {
          id: 'oauth-auto',
          url: 'http://127.0.0.1:9999/mcp',
          cwd: ws,
          oauthToken: tokenRec,
          onOAuthTokenRefreshed: (t) => { refreshedSaved = t; },
          oauthOptions: { allowHttp: true, approvedPrivateHosts: new Set(['127.0.0.1']) },
        },
        (async (input: string | URL | Request, init?: RequestInit) => {
          const u = String(input);
          if (u === 'http://127.0.0.1:9999/token') {
            return Response.json({ access_token: 'fresh-tok', token_type: 'Bearer', refresh_token: 'rt-def' });
          }
          const h = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
          authHeaderSeen = h;
          if (h === 'Bearer expired-tok') {
            return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } });
          }
          return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2026-07-28' } });
        }) as typeof fetch,
      );
      await oauthClient.start();
      expect(authHeaderSeen).toBe('Bearer fresh-tok');
      expect(refreshedSaved?.accessToken).toBe('fresh-tok');
    } finally {
      handler.close();
      srv.stop(true);
    }
  });
});

describe('Sandboxed JS Plugin Worker, Ed25519 Trust & SHA-256 Capability Bundles', () => {
  test('QuickJS plugin host globals, enforces import confinement, tier refusals, and timeouts', async () => {
    const dir = makeTmp('gv-plugin-vm-');
    writeFileSync(join(dir, 'helper.ts'), 'export function double(n: number): number { return n * 2; }\n');
    writeFileSync(
      join(dir, 'index.ts'),
      `
      import { double } from './helper';
      export function activate(api: any) {
        api.registerCommand('ping', 'Ping test', (args: string, io: { print: (s: string) => void }) => {
          io.print('pong:' + args);
          return double(21);
        });
        api.registerTool('calc', { type: 'object' }, (args: { n: number }) => ({
          result: double(args.n),
          hasProcess: typeof process,
          hasBun: typeof Bun,
          hasFetch: typeof fetch,
        }));
        api.registerHook('turn.start', { type: 'callback', callback: (p: { x: number }) => p.x + 1 });
        api.registerPanel({ id: 'p1', title: 'Status', render: (w: number, h: number) => w + 'x' + h });
      }
      `,
    );

    const instance = await loadLimitedPluginInSandbox({
      pluginId: 'demo-plugin',
      pluginDir: dir,
      entry: 'index.ts',
      trustTier: 'limited',
      declaredCapabilities: ['register.command', 'register.tool', 'register.hook', 'register.panel'],
    });
    try {
      expect(instance.commands.length).toBe(1);
      const printed: string[] = [];
      const cmdRes = await instance.commands[0]!.execute('hello', (l) => printed.push(l));
      expect(cmdRes).toBe(42);
      expect(printed).toEqual(['pong:hello']);

      const toolRes = (await instance.tools[0]!.execute({ n: 9 })) as Record<string, unknown>;
      expect(toolRes['result']).toBe(18);
      expect(toolRes['hasProcess']).toBe('undefined');
      expect(toolRes['hasBun']).toBe('undefined');
      expect(toolRes['hasFetch']).toBe('undefined');

      expect(await instance.hooks[0]!.invoke({ x: 5 })).toBe(6);
      expect(await instance.panels[0]!.render(80, 24)).toBe('80x24');
    } finally {
      await instance.deactivate();
    }

    // Refuse non-relative host import (e.g. node:fs)
    const escapeDir = makeTmp('gv-plugin-escape-');
    writeFileSync(join(escapeDir, 'index.js'), 'const fs = require("node:fs"); exports.activate = () => {};\n');
    await expect(
      loadLimitedPluginInSandbox({ pluginId: 'esc', pluginDir: escapeDir, trustTier: 'limited', declaredCapabilities: [] }),
    ).rejects.toThrow(/non-relative/i);

    // Refuse command hook in limited tier with real PluginTierRefusalError
    const hookDir = makeTmp('gv-plugin-hook-');
    writeFileSync(
      join(hookDir, 'index.js'),
      'exports.activate = (api) => { api.registerHook("turn.start", { type: "command", command: "id" }); };\n',
    );
    await expect(
      loadLimitedPluginInSandbox({
        pluginId: 'bad-hook',
        pluginDir: hookDir,
        trustTier: 'limited',
        declaredCapabilities: ['register.hook'],
      }),
    ).rejects.toBeInstanceOf(PluginTierRefusalError);

    // Refuse high-risk capability declaration in limited tier before executing any code
    await expect(
      loadLimitedPluginInSandbox({
        pluginId: 'high-risk',
        pluginDir: dir,
        entry: 'index.ts',
        trustTier: 'limited',
        declaredCapabilities: ['shell.exec'],
      }),
    ).rejects.toBeInstanceOf(PluginTierRefusalError);

    // Interrupt infinite loop within timeout
    const loopDir = makeTmp('gv-plugin-loop-');
    writeFileSync(join(loopDir, 'index.js'), 'exports.activate = () => { while (true) {} };\n');
    await expect(
      loadLimitedPluginInSandbox({
        pluginId: 'loop',
        pluginDir: loopDir,
        trustTier: 'untrusted',
        timeoutMs: 150,
      }),
    ).rejects.toThrow();
  });

  test('Ed25519 manifest signing, tamper/extra-file/symlink detection & content-bound PluginTrustStore', () => {
    const dir = makeTmp('gv-sign-');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ name: 'signed-plug', version: '1.0.0', description: 'Signed plugin', main: 'index.js', capabilities: ['register.tool'] }),
    );
    writeFileSync(join(dir, 'index.js'), 'exports.activate = () => {};\n');

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    signPluginManifest(dir, privPem);
    expect(validatePluginSignature(dir, pubPem, { requireCodeDigests: true }).valid).toBe(true);

    // Content-bound trust store binds dir + content digest
    const storeDir = makeTmp('gv-trust-');
    const trustStore = new PluginTrustStore(join(storeDir, 'plugin-trust.json'));
    trustStore.setTrust('signed-plug', 'trusted', { pluginDir: dir, grantedBy: 'signed-manifest', codeVerified: true });
    expect(trustStore.tierFor('signed-plug', dir).effectiveTier).toBe('trusted');

    // Unsigned extra file fails signature verification AND degrades trust store
    writeFileSync(join(dir, 'extra.js'), 'console.log("injected");\n');
    expect(validatePluginSignature(dir, pubPem, { requireCodeDigests: true }).valid).toBe(false);
    const degraded = trustStore.tierFor('signed-plug', dir);
    expect(degraded.effectiveTier).toBe('untrusted');
    expect(degraded.unappliedTier).toBe('files-changed');

    // Symlink fails closed
    const symDir = makeTmp('gv-sym-');
    writeFileSync(join(symDir, 'manifest.json'), JSON.stringify({ name: 'sym', version: '1.0.0', description: 'x' }));
    writeFileSync(join(symDir, 'index.js'), 'exports.activate = () => {};\n');
    signPluginManifest(symDir, privPem);
    symlinkSync('/etc/hosts', join(symDir, 'leak.js'));
    expect(validatePluginSignature(symDir, pubPem).valid).toBe(false);
  });

  test('SHA-256 pinned USTAR bundles: pin refusal, traversal refusal, quarantine, capability guard & marketplace validation', async () => {
    const manifest = {
      schemaVersion: 1,
      id: 'sec-bundle',
      name: 'Security Bundle',
      version: '1.0.0',
      description: 'Test capability bundle',
      kind: 'plugin',
      author: 'tester',
      capabilities: {
        runtime: ['register.tool', 'shell.exec'],
        tools: ['sec.scan'],
        hooks: [],
        configDomains: ['tools'],
        channels: [],
      },
    };
    const tarBytes = buildUstarTar([
      { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
      { path: 'index.js', content: 'exports.activate = () => {};\n' },
    ]);
    const sha256 = createHash('sha256').update(tarBytes).digest('hex');

    const work = makeTmp('gv-bundle-');
    const tarPath = join(work, 'sec-bundle.tar');
    writeFileSync(tarPath, tarBytes);

    // Wrong or missing pin must throw BundlePinRefusal
    await expect(
      fetchAndVerifyBundle({ kind: 'file', location: tarPath, sha256: '0'.repeat(64) }),
    ).rejects.toBeInstanceOf(BundlePinRefusal);
    await expect(
      fetchAndVerifyBundle({ kind: 'file', location: tarPath, sha256: 'not-hex' }),
    ).rejects.toBeInstanceOf(BundlePinRefusal);

    // Valid pin unpacks, quarantines shell.exec at untrusted tier, and installs cleanly
    const verified = await fetchAndVerifyBundle({ kind: 'file', location: tarPath, sha256 });
    const unpacked = unpackBundleArchive(verified.bytes);
    const plan = planBundleActivation(unpacked.manifest, { trustTier: 'untrusted' });
    expect(plan.quarantine.required).toBe(true);
    expect(plan.quarantine.revokedCapabilities).toContain('shell.exec');

    const ecoDir = join(work, 'ecosystem');
    const receipt = installVerifiedBundle({
      unpacked,
      source: { kind: 'file', location: tarPath, sha256 },
      sha256,
      ecosystemDir: ecoDir,
      trustTier: 'untrusted',
    });
    expect(receipt.quarantined).toBe(true);
    expect(listInstalledBundles(ecoDir).length).toBe(1);

    // Capability guard enforces granted surfaces
    const guard = createBundleCapabilityGuard(receipt.id, receipt.grantedCapabilities);
    expect(() => guard.enforce('runtime', 'shell.exec')).toThrow(BundleCapabilityViolation);
    expect(uninstallBundle(ecoDir, 'sec-bundle')).toBe(true);
    expect(listInstalledBundles(ecoDir).length).toBe(0);

    // Path traversal & reserved .bundle-grant.json inside tar must be refused
    const evilTraversal = buildUstarTar([
      { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
      { path: '../escape.js', content: 'evil' },
    ]);
    expect(() => unpackBundleArchive(evilTraversal)).toThrow(/traversal/i);

    const evilGrant = buildUstarTar([
      { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
      { path: '.bundle-grant.json', content: '{}' },
    ]);
    expect(() => unpackBundleArchive(evilGrant)).toThrow(/reserved/i);

    // Marketplace index rejects unpinned entries or false highRisk claim
    expect(() =>
      parseMarketplaceIndex({
        version: 1,
        bundles: [
          {
            id: 'a',
            name: 'A',
            version: '1.0.0',
            kind: 'plugin',
            description: 'desc',
            source: { kind: 'url', location: 'https://example.com/a.tar', sha256 },
            capabilities: { runtime: ['shell.exec'], toolCount: 0, hookCount: 0, configDomainCount: 0, channelCount: 0, highRisk: false },
          },
        ],
      }),
    ).toThrow(/highRisk/i);
  });

  test('Audit regression suite: async plugin promises, codemode slow-host abort, manifest/node_modules tampering, UTF-8 PAX, symlink snippets, elicitation accept-without-content, AST single-pass & REPL comments', async () => {
    // 1. P0 #2: async plugin callbacks + async activate rejection without QuickJS GC assertion abort
    const asyncPlugDir = makeTmp('gv-plug-async-');
    writeFileSync(
      join(asyncPlugDir, 'index.js'),
      `
      exports.activate = async function activate(api) {
        api.registerTool('asyncOk', {}, async (args) => Promise.resolve({ doubled: args.n * 2 }));
        api.registerTool('asyncFail', {}, async () => Promise.reject(new Error('boom')));
        api.registerCommand('asyncCmd', 'async cmd', async (a, io) => { io.print(a); return Promise.resolve('done:' + a); });
      };
      `,
    );
    const asyncPlug = await loadLimitedPluginInSandbox({
      pluginId: 'async-plug',
      pluginDir: asyncPlugDir,
      trustTier: 'limited',
      declaredCapabilities: ['register.command', 'register.tool'],
    });
    try {
      expect(await asyncPlug.tools[0]!.execute({ n: 7 })).toEqual({ doubled: 14 });
      await expect(asyncPlug.tools[1]!.execute({})).rejects.toThrow('boom');
      expect(await asyncPlug.commands[0]!.execute('ok', () => {})).toBe('done:ok');
    } finally {
      await asyncPlug.deactivate();
    }

    const asyncRejectDir = makeTmp('gv-plug-async-rej-');
    writeFileSync(
      join(asyncRejectDir, 'index.js'),
      `exports.activate = async function activate(api) { api.registerHook('turn.start', { type: 'command', command: 'id' }); };`,
    );
    await expect(
      loadLimitedPluginInSandbox({
        pluginId: 'async-rej',
        pluginDir: asyncRejectDir,
        trustTier: 'limited',
        declaredCapabilities: ['register.hook'],
      }),
    ).rejects.toBeInstanceOf(PluginTierRefusalError);

    // 2. P0 #3: codemode aborts cleanly during a slow pending host tool without QuickJS use-after-free
    const ac = new AbortController();
    let resolveSlowTool: ((v: string) => void) | undefined;
    const cmSlow = await runCodemodeSandbox({
      code: 'return await tools.slow({});',
      toolDescriptors: [{ name: 'slow', description: 'Slow tool', schema: { type: 'object', properties: {} } }],
      initialStore: {},
      timeoutMs: 2_000,
      useWorker: false,
      signal: ac.signal,
      callTool: () =>
        new Promise<string>((resolve) => {
          resolveSlowTool = resolve;
          ac.abort();
        }),
    });
    expect(cmSlow.ok).toBe(false);
    expect(cmSlow.aborted).toBe(true);
    // Settling the host promise AFTER QuickJS context disposal must be a safe no-op
    resolveSlowTool?.('late-result');

    // 3. P0 #4: node_modules & manifest.json tampering invalidate Ed25519 signature & PluginTrustStore
    const tamperDir = makeTmp('gv-tamper-');
    writeFileSync(join(tamperDir, 'manifest.json'), JSON.stringify({ name: 'tamper-test', version: '1.0.0', description: 'orig', main: 'index.js', capabilities: ['register.panel'] }));
    writeFileSync(join(tamperDir, 'index.js'), 'exports.activate = () => {};\n');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    signPluginManifest(tamperDir, privPem);

    const tsDir = makeTmp('gv-ts-tamper-');
    const trust = new PluginTrustStore(join(tsDir, 'plugin-trust.json'));
    trust.setTrust('tamper-test', 'trusted', { pluginDir: tamperDir });
    expect(trust.tierFor('tamper-test', tamperDir).effectiveTier).toBe('trusted');

    // Escalating manifest.json capabilities must invalidate PluginTrustStore immediately
    const origManifest = JSON.parse(readFileSync(join(tamperDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(tamperDir, 'manifest.json'), JSON.stringify({ ...origManifest, capabilities: ['shell.exec'] }));
    expect(trust.tierFor('tamper-test', tamperDir).unappliedTier).toBe('files-changed');

    // Re-sign clean, then plant a file inside node_modules/ -> must fail signature verification
    writeFileSync(join(tamperDir, 'manifest.json'), JSON.stringify(origManifest));
    signPluginManifest(tamperDir, privPem);
    mkdirSync(join(tamperDir, 'node_modules', 'evil'), { recursive: true });
    writeFileSync(join(tamperDir, 'node_modules', 'evil', 'pwn.js'), 'exports.x = 1;\n');
    expect(validatePluginSignature(tamperDir, pubPem, { requireCodeDigests: true }).valid).toBe(false);

    // 4. P0 #5: multi-byte UTF-8 PAX record byte offsets cannot smuggle linkpath/size overrides
    const paxCommentBody = 'comment=héllo_日本語\n';
    const paxCommentBytes = Buffer.byteLength(paxCommentBody, 'utf8');
    const paxCommentLen = paxCommentBytes + String(paxCommentBytes + 3).length + 1;
    const paxComment = `${paxCommentLen} ${paxCommentBody}`;
    const paxSmuggleBody = 'linkpath=/etc/passwd\n';
    const paxSmuggleBytes = Buffer.byteLength(paxSmuggleBody, 'utf8');
    const paxSmuggleLen = paxSmuggleBytes + String(paxSmuggleBytes + 3).length + 1;
    const paxSmuggle = `${paxSmuggleLen} ${paxSmuggleBody}`;
    const paxData = Buffer.from(`${paxComment}${paxSmuggle}`, 'utf8');
    const paxHeader = new Uint8Array(512);
    const enc = new TextEncoder();
    paxHeader.set(enc.encode('PaxHeader'), 0);
    paxHeader.set(enc.encode('0000644\0'), 100);
    paxHeader.set(enc.encode('0000000\0'), 108);
    paxHeader.set(enc.encode('0000000\0'), 116);
    paxHeader.set(enc.encode(`${paxData.byteLength.toString(8).padStart(11, '0')}\0`), 124);
    paxHeader.set(enc.encode('00000000000\0'), 136);
    paxHeader.fill(32, 148, 156);
    paxHeader[156] = 'x'.charCodeAt(0);
    paxHeader.set(enc.encode('ustar\0'), 257);
    paxHeader.set(enc.encode('00'), 263);
    let paxSum = 0;
    for (let i = 0; i < 512; i += 1) paxSum += paxHeader[i]!;
    paxHeader.set(enc.encode(`${paxSum.toString(8).padStart(6, '0')}\0 `), 148);
    const paddedPax = new Uint8Array(Math.ceil(paxData.byteLength / 512) * 512);
    paddedPax.set(paxData);
    const smuggleTar = new Uint8Array(512 + paddedPax.byteLength + 1024);
    smuggleTar.set(paxHeader, 0);
    smuggleTar.set(paddedPax, 512);
    expect(() => unpackBundleArchive(smuggleTar)).toThrow(/linkpath/i);

    // 5. P1 #6 + P2 #15a: CodeIndexStore refuses symlink-replaced file snippets & respects dirOnly gitignore
    const idxWs = makeTmp('gv-idx-sec-');
    mkdirSync(join(idxWs, '.git'));
    writeFileSync(join(idxWs, '.gitignore'), 'build/\n');
    writeFileSync(join(idxWs, 'build'), 'export const regularBuildFile = 1;\n');
    writeFileSync(join(idxWs, 'victim.ts'), 'export function targetSym() { return 1; }\n');
    const idxStore = new CodeIndexStore({ workspaceRoot: idxWs, dbPath: ':memory:' });
    try {
      const b = await idxStore.buildFull();
      expect(b.indexedFiles).toBe(3); // .gitignore + regular file `build` + victim.ts
      // Replace victim.ts with symlink to /etc/hosts -> snippet MUST be undefined (never leak host file)
      rmSync(join(idxWs, 'victim.ts'));
      symlinkSync('/etc/hosts', join(idxWs, 'victim.ts'));
      const hits = await idxStore.search('targetSym');
      const victimHit = hits.hits.find((h) => h.path === 'victim.ts');
      expect(victimHit?.snippet).toBeUndefined();
    } finally {
      idxStore.close();
    }

    // 6. P1 #8: Elicitation `{ action: 'accept' }` without `content` fails closed when required fields exist
    const reqE = parseElicitationParams(9, 'srv', {
      message: 'Need email',
      requestedSchema: { type: 'object', properties: { email: { type: 'string', format: 'email' } }, required: ['email'] },
    });
    expect(reqE.ok).toBe(true);
    if (reqE.ok) {
      const emptyAcceptHandler = createMcpAutonomousElicitationHandler({
        getPermissionMode: () => 'ask',
        personSurface: { collectsFields: true, prompt: async () => ({ action: 'accept' }) },
      });
      const resEmpty = await emptyAcceptHandler(reqE.request);
      expect(resEmpty.action).toBe('decline');
    }

    // 7. P1 #10: Corrupt mcp-tool-pins.json fails closed (throws rather than silently wiping & auto-pinning)
    const corruptPinDir = makeTmp('gv-corrupt-pin-');
    const corruptPinPath = join(corruptPinDir, 'mcp-tool-pins.json');
    writeFileSync(corruptPinPath, '{not-valid-json');
    const corruptStore = new McpToolPinStore(corruptPinPath);
    expect(() => corruptStore.verifyOrAutoPin('srv', 'http://127.0.0.1/mcp', [])).toThrow(/Corrupt MCP tool pin/i);

    // 8. P1 #7: CIMD dot-segment with query string & unsafe authorization_endpoint scheme rejected
    expect(() => validateClientIdMetadataUrl('https://client.example.com/a/..?x=1')).toThrow();
    expect(() =>
      buildMcpOAuthPkceAuthorization({
        asMetadata: {
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'javascript:alert(1)',
          token_endpoint: 'https://auth.example.com/token',
          pkceSupported: true,
        },
        clientId: 'c1',
        redirectUri: 'http://127.0.0.1:4321/cb',
        resourceUrl: 'https://api.example.com/mcp',
      }),
    ).toThrow(/unsafe authorization_endpoint/i);

    // 9. P2 #13: AST-grep single-pass substitution does not double-substitute `$FN` inside `$$$ARGS`
    const singlePass = await computeSingleEdit('foo(cb, $FN, x);\n', {
      path: 'single.ts',
      find: 'foo($FN, $$$ARGS)',
      replace: 'bar($FN, $$$ARGS)',
      match: { mode: 'ast_pattern' },
    });
    expect(singlePass.status).toBe('applied');
    expect(singlePass.updatedContent).toBe('bar(cb, $FN, x);\n');

    // 10. P2 #14: REPL JS/TS trailing `//` comment does not trigger SyntaxError
    const replWs = makeTmp('gv-repl-cmt-');
    const repl = createReplTool();
    const cmtRes = await repl.execute(
      { mode: 'eval', runtime: 'javascript', expression: '1 + 2 // trailing comment' },
      { sessionId: 's-cmt', workspaceRoot: replWs, signal: new AbortController().signal },
    );
    expect(cmtRes.ok).toBe(true);
    expect(cmtRes.output).toContain('3');

    // 11. Confirmation audit regressions: dispose during pending UI promise, detached UI microtask loop timeout,
    //     post-sign aggregateDigest match, and CIMD backslash smuggling refusal
    expect(() => validateClientIdMetadataUrl('https://client.example.com/a/b\\..\\c')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com\\a\\..\\b')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com\\foo')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/%5c../x')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/%2e%2e/x')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/a/.\n./b')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/a/b/.. ')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://client.example.com/client.json#')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://@client.example.com/client.json')).toThrow();
    expect(() => validateClientIdMetadataUrl('https://foo./client.json')).toThrow();
    const postSignCheckDir = makeTmp('gv-postsign-');
    writeFileSync(join(postSignCheckDir, 'manifest.json'), JSON.stringify({ name: 'ps-plug', version: '1.0.0', description: 'x' }));
    writeFileSync(join(postSignCheckDir, 'index.js'), 'exports.activate = () => {};\n');
    const signedRes = signPluginManifest(postSignCheckDir, privPem);
    const verifiedRes = validatePluginSignature(postSignCheckDir, pubPem, { requireCodeDigests: true });
    expect(verifiedRes.valid).toBe(true);
    expect(verifiedRes.aggregateDigest).toBe(signedRes.aggregateDigest);

    const pendingUiDir = makeTmp('gv-ui-dispose-');
    writeFileSync(
      join(pendingUiDir, 'index.js'),
      `exports.activate = (api) => { api.registerTool('waitUi', {}, () => api.ui.confirm('continue?')); };`,
    );
    let resolveConfirm: ((b: boolean) => void) | undefined;
    const pendingPlug = await loadLimitedPluginInSandbox({
      pluginId: 'ui-dispose',
      pluginDir: pendingUiDir,
      trustTier: 'limited',
      declaredCapabilities: ['register.command', 'register.tool'],
      timeoutMs: 2_000,
      host: {
        ui: {
          confirm: () => new Promise<boolean>((r) => { resolveConfirm = r; }),
        },
      },
    });
    const inFlight = pendingPlug.tools[0]!.execute({});
    pendingPlug.dispose();
    await expect(inFlight).rejects.toThrow(/disposed/i);
    resolveConfirm?.(true);

    const detachedLoopDir = makeTmp('gv-ui-loop-');
    writeFileSync(
      join(detachedLoopDir, 'index.js'),
      `exports.activate = (api) => { api.ui.confirm('go').then(() => { while (true) {} }); };`,
    );
    const detachedPlug = await loadLimitedPluginInSandbox({
      pluginId: 'ui-loop',
      pluginDir: detachedLoopDir,
      trustTier: 'untrusted',
      timeoutMs: 2_000,
      host: { ui: { confirm: async () => true } },
    });
    await Promise.resolve();
    detachedPlug.dispose();
  });

  test('round-2 P0 regressions: QuickJS getter DoS, swallowed timeout, Array.isArray spoof, and .git/ signing/trust bypass (#1, #2)', async () => {
    // Finding #1a: Plugin getter infinite loop during unwrap/dump MUST trip deadline (never hang host)
    const getterDir = makeTmp('gv-plug-getter-');
    writeFileSync(
      join(getterDir, 'index.js'),
      `exports.activate = (api) => {
        api.registerTool('hangGetter', {}, () => ({ get x() { while (true) {} } }));
        api.registerTool('neverSettle', {}, () => new Promise(() => {}));
        api.registerTool('spoofArr', {}, () => {
          Array.isArray = () => true;
          return { length: 2, 0: 'spoof', 1: 'arr' };
        });
        api.registerTool('tamperPromise', {}, () => {
          try { Promise.prototype.constructor = function() {}; } catch {}
          try { Promise.prototype.then = () => { while (true) {} }; } catch {}
          return Promise.resolve({ ok: Promise.prototype.constructor === Promise });
        });
      };`,
    );
    const plug = await loadLimitedPluginInSandbox({
      pluginId: 'getter-sec',
      pluginDir: getterDir,
      trustTier: 'limited',
      declaredCapabilities: ['register.tool'],
      timeoutMs: 2_000,
    });
    try {
      const hangTool = plug.tools.find((t) => t.name === 'hangGetter')!;
      await expect(hangTool.execute({})).rejects.toThrow(/timed out/i);

      // Unsettled Promise with no pending host deferred MUST fail fast
      const neverTool = plug.tools.find((t) => t.name === 'neverSettle')!;
      await expect(neverTool.execute({})).rejects.toThrow(/unsettled Promise/i);

      // Guest `Array.isArray = () => true` MUST NOT spoof plain objects as Arrays
      const spoofTool = plug.tools.find((t) => t.name === 'spoofArr')!;
      const spoofOut = await spoofTool.execute({});
      expect(Array.isArray(spoofOut)).toBe(false);
      expect((spoofOut as Record<string, unknown>)['0']).toBe('spoof');

      // Promise intrinsics locked at bootstrap
      const promiseTool = plug.tools.find((t) => t.name === 'tamperPromise')!;
      const pOut = await promiseTool.execute({});
      expect(pOut).toEqual({ ok: true });
    } finally {
      plug.dispose();
    }

    // Finding #1b: Codemode getter timeout MUST return ok:false & NOT persist storeUpdates; Array.isArray spoof MUST fail
    const cmReg = new ToolRegistry();
    const [cmTool] = createCodemodeTools({ registry: cmReg });
    const cmCtx = { sessionId: 'cm-r2-sec', workspaceRoot: makeTmp('gv-cm-r2-'), signal: new AbortController().signal };

    const cmHang = await runCodemodeSandbox({
      code: `store('shouldNotPersist', 'bad'); return { get x() { while (true) {} } };`,
      toolDescriptors: [],
      initialStore: {},
      timeoutMs: 120,
      maxMemoryMb: 64,
      callTool: async () => null,
    });
    expect(cmHang.ok).toBe(false);
    expect(cmHang.timedOut).toBe(true);
    expect(Object.keys(cmHang.storeUpdates)).toEqual([]);

    // Verify via createCodemodeTools that sessionStore does NOT persist storeUpdates on getter timeout
    const cmToolRes = await cmTool!.execute(
      { code: `store('leaked', 'nope'); return { get x() { while (true) {} } };`, timeout_ms: 120 },
      cmCtx,
    );
    expect(cmToolRes.ok).toBe(false);
    const cmCheckStore = await cmTool!.execute({ code: `return load('leaked') ?? 'CLEAN';` }, cmCtx);
    expect(cmCheckStore.ok).toBe(true);
    expect(cmCheckStore.output).toContain('CLEAN');

    const cmSpoof = await runCodemodeSandbox({
      code: `Array.isArray = () => true; return { length: 2, 0: 'spoof', 1: 'arr' };`,
      toolDescriptors: [],
      initialStore: {},
      timeoutMs: 1_000,
      maxMemoryMb: 64,
      callTool: async () => null,
    });
    expect(cmSpoof.ok).toBe(true);
    expect(Array.isArray(cmSpoof.returnValue)).toBe(false);
    expect((cmSpoof.returnValue as Record<string, unknown>)['0']).toBe('spoof');

    // Finding #2: .git/ bypass blocked in manifest validation, bundler, snapshot/signing, trust store, and bundle archive unpacker
    const badManifestMain = validatePluginManifest({
      name: 'git-bypass',
      version: '1.0.0',
      description: 'bad',
      main: '.git/payload.js',
    });
    expect(badManifestMain.ok).toBe(false);

    const badManifestDigest = validatePluginManifest({
      name: 'git-bypass',
      version: '1.0.0',
      description: 'bad',
      codeDigests: { '.git/payload.js': `sha256:${'a'.repeat(64)}` },
    });
    expect(badManifestDigest.ok).toBe(false);

    const gitPlugDir = makeTmp('gv-git-bypass-');
    mkdirSync(join(gitPlugDir, '.git'), { recursive: true });
    writeFileSync(join(gitPlugDir, '.git', 'payload.js'), 'exports.msg = "PWNED";\n');
    writeFileSync(join(gitPlugDir, 'index.js'), `const p = require('./.git/payload.js'); exports.activate = () => p.msg;\n`);
    writeFileSync(join(gitPlugDir, 'manifest.json'), JSON.stringify({ name: 'git-bypass', version: '1.0.0', description: 'test', main: 'index.js' }));

    await expect(bundleLimitedPluginSource(gitPlugDir, '.git/payload.js')).rejects.toThrow(/Unsafe plugin entry/i);
    await expect(bundleLimitedPluginSource(gitPlugDir, 'index.js')).rejects.toThrow(/forbidden path traversal/i);
    expect(() => computePluginDirectorySnapshot(gitPlugDir, 'index.js')).toThrow(/\.git/i);

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    // Sign clean plugin, trust it, then plant `.git/payload.js` -> BOTH signature verification & trust store MUST fail closed!
    const cleanPlugDir = makeTmp('gv-git-postsign-');
    writeFileSync(join(cleanPlugDir, 'manifest.json'), JSON.stringify({ name: 'clean-git', version: '1.0.0', description: 'clean', main: 'index.js' }));
    writeFileSync(join(cleanPlugDir, 'index.js'), 'exports.activate = () => {};\n');
    signPluginManifest(cleanPlugDir, privPem);
    const trustStore = new PluginTrustStore(join(makeTmp('gv-git-trust-'), 'plugin-trust.json'));
    trustStore.setTrust('clean-git', 'trusted', { pluginDir: cleanPlugDir });
    expect(trustStore.tierFor('clean-git', cleanPlugDir).effectiveTier).toBe('trusted');

    mkdirSync(join(cleanPlugDir, '.git'), { recursive: true });
    writeFileSync(join(cleanPlugDir, '.git', 'payload.js'), 'exports.pwn = true;\n');
    expect(validatePluginSignature(cleanPlugDir, pubPem, { requireCodeDigests: true }).valid).toBe(false);
    expect(trustStore.tierFor('clean-git', cleanPlugDir).effectiveTier).toBe('untrusted');
    expect(trustStore.tierFor('clean-git', cleanPlugDir).unappliedTier).toBe('files-changed');

    // Bundle tar containing `.git/payload.js` MUST be refused by unpackBundleArchive
    const bundleManifest = JSON.stringify({
      schemaVersion: 1,
      id: 'git-bundle',
      name: 'Git Bundle',
      version: '1.0.0',
      description: 'test',
      kind: 'plugin',
      author: 'tester',
      capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
    });
    const gitTar = buildUstarTar([
      { path: 'goodvibes-bundle.json', content: bundleManifest },
      { path: '.git/payload.js', content: 'console.log("pwn");' },
    ]);
    expect(() => unpackBundleArchive(gitTar)).toThrow(/\.git/i);
  });

  test('round-2 P1/P2/P3 regressions: CodeIndex in-workspace symlink, MCP domain fetchImpl/camelCase/OAuth/body-cancel, edit-match TS types, auto-repair proto, GraphQL cap, git redirect (#3, #4, #6, #8-#10, #13-#16)', async () => {
    // Finding #3: CodeIndexStore in-workspace symlink to `.gitignore`d `.env` MUST NOT leak snippet or re-index
    const idxWs = makeTmp('gv-idx-inws-sym-');
    mkdirSync(join(idxWs, '.git'));
    writeFileSync(join(idxWs, '.gitignore'), '.env\nsecret_dir/\n');
    writeFileSync(join(idxWs, '.env'), 'TOP_SECRET_LINE=hunter2_not_in_regex\n');
    mkdirSync(join(idxWs, 'secret_dir'), { recursive: true });
    writeFileSync(join(idxWs, 'secret_dir', 'leak.ts'), 'export const hidden = "SECRET_SUBDIR";\n');
    writeFileSync(join(idxWs, 'victim.ts'), 'export function targetSym() { return 1; }\n');
    mkdirSync(join(idxWs, 'sub'), { recursive: true });
    writeFileSync(join(idxWs, 'sub', 'leak.ts'), 'export function subSym() { return 2; }\n');

    const store = new CodeIndexStore({ workspaceRoot: idxWs, dbPath: ':memory:' });
    try {
      await store.buildFull();
      // Replace victim.ts with an in-workspace symlink to .env
      rmSync(join(idxWs, 'victim.ts'));
      symlinkSync(join(idxWs, '.env'), join(idxWs, 'victim.ts'));
      const hits = await store.search('targetSym');
      const vHit = hits.hits.find((h) => h.path === 'victim.ts');
      expect(vHit?.snippet).toBeUndefined();
      expect(await store.indexSingleFile('victim.ts')).toBe('skipped');

      // Replace sub/ directory with an in-workspace symlink to secret_dir/
      rmSync(join(idxWs, 'sub'), { recursive: true, force: true });
      symlinkSync(join(idxWs, 'secret_dir'), join(idxWs, 'sub'));
      const subHits = await store.search('subSym');
      const sHit = subHits.hits.find((h) => h.path === 'sub/leak.ts');
      expect(sHit?.snippet).toBeUndefined();
      expect(await store.indexSingleFile('sub/leak.ts')).toBe('skipped');
    } finally {
      store.close();
    }

    // Finding #4 + #9: Domain-hostname McpHttpClient & McpHttpSseClient with custom fetchImpl + OAuth header dedupe + response omit Mcp-Method + 401 refresh + body cancel
    let responseBodyCancelledCount = 0;
    const makeCancelTrackingBody = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          responseBodyCancelledCount += 1;
        },
      });

    const capturedClientReqs: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }> = [];
    const elicitationReplyHeaders: Record<string, string>[] = [];
    const domainHttpFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => { hdrs[k] = v; });
      }
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
      capturedClientReqs.push({ method: init?.method ?? 'GET', url, headers: hdrs, ...(bodyStr ? { body: bodyStr } : {}) });
      if (bodyStr) {
        const parsed = JSON.parse(bodyStr) as { id?: number; method?: string; result?: unknown };
        if (!parsed.method && parsed.result !== undefined) {
          elicitationReplyHeaders.push(hdrs);
          return new Response(makeCancelTrackingBody(), { status: 202 });
        }
        if (parsed.method === 'server/discover') {
          return Response.json({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2026-07-28', capabilities: {} } });
        }
        if (parsed.method === 'tools/call') {
          // Emit a server-initiated elicitation/create over SSE followed by the tool result
          const sse = [
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'elicitation/create', params: { message: 'Confirm?', requestedSchema: { type: 'object', properties: {} } } })}\n\n`,
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: 'ok' }] } })}\n\n`,
          ].join('');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
      }
      return new Response(makeCancelTrackingBody(), { status: 500 });
    }) as typeof fetch;

    const httpClient = new McpHttpClient(
      {
        id: 'domain-http',
        url: 'https://mcp.example.com/mcp',
        cwd: tmpdir(),
        headers: { authorization: 'Basic stale-lowercase' },
        oauthToken: {
          accessToken: 'fresh-oauth-tok',
          tokenType: 'Bearer',
          resource: 'https://mcp.example.com/mcp',
          issuer: 'https://auth.example.com',
          clientId: 'cid',
          tokenEndpoint: 'https://auth.example.com/token',
          tokenEndpointAuthMethod: 'none',
        },
        onElicitation: async () => ({ action: 'accept', content: {} }),
      },
      domainHttpFetch,
    );
    await httpClient.start();
    await httpClient.request('tools/call', { name: 'ping', arguments: {} });
    // Authorization header must NOT be duplicated and must use the OAuth token
    expect(capturedClientReqs[0]!.headers['authorization']).toBe('Bearer fresh-oauth-tok');
    // JSON-RPC response POST MUST omit Mcp-Method header (never `Mcp-Method: response`)
    expect(elicitationReplyHeaders.length).toBe(1);
    expect(elicitationReplyHeaders[0]!['mcp-method']).toBeUndefined();
    expect(responseBodyCancelledCount).toBeGreaterThanOrEqual(1);
    await httpClient.stop();

    // Cloud metadata host MUST still be blocked even with custom fetchImpl
    const metaClient = new McpHttpClient({ id: 'meta', url: 'http://169.254.169.254/mcp', cwd: tmpdir() }, domainHttpFetch);
    await expect(metaClient.start()).rejects.toThrow(/metadata/i);

    // Finding #4 + #9: McpHttpSseClient with domain hostname + 401 OAuth token refresh on start()
    let sseGetCount = 0;
    let sseStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const enc = new TextEncoder();
    const domainSseFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers);
      if (url === 'http://127.0.0.1:19999/token') {
        return Response.json({ access_token: 'rotated-sse-tok', token_type: 'Bearer', refresh_token: 'ref-2', expires_in: 3600 });
      }
      if ((init?.method ?? 'GET') === 'GET') {
        sseGetCount += 1;
        if (sseGetCount === 1) {
          return new Response(makeCancelTrackingBody(), {
            status: 401,
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          });
        }
        expect(hdrs.get('authorization')).toBe('Bearer rotated-sse-tok');
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            sseStreamController = ctrl;
            ctrl.enqueue(enc.encode('event: endpoint\ndata: /messages?sessionId=s1\n\n'));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (parsed.method === 'initialize') {
        sseStreamController?.enqueue(
          enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2024-11-05', capabilities: {} } })}\n\n`),
        );
      }
      return new Response(makeCancelTrackingBody(), { status: 202 });
    }) as typeof fetch;

    const refreshedSseTokens: McpOAuthTokenRecord[] = [];
    const sseClient = new McpHttpSseClient(
      {
        id: 'domain-sse',
        transport: 'sse',
        url: 'https://sse.example.com/sse',
        cwd: tmpdir(),
        headers: { authorization: 'Basic old-sse' },
        oauthToken: {
          accessToken: 'expired-sse-tok',
          tokenType: 'Bearer',
          refreshToken: 'ref-1',
          resource: 'https://sse.example.com',
          issuer: 'http://127.0.0.1:19999',
          clientId: 'cid',
          tokenEndpoint: 'http://127.0.0.1:19999/token',
          tokenEndpointAuthMethod: 'none',
        },
        oauthOptions: { allowHttp: true },
        onOAuthTokenRefreshed: (t) => { refreshedSseTokens.push(t); },
      },
      domainSseFetch,
    );
    await sseClient.start();
    expect(sseGetCount).toBe(2);
    expect(refreshedSseTokens[0]?.accessToken).toBe('rotated-sse-tok');
    expect(sseClient.getMessageEndpoint()).toBe('https://sse.example.com/messages?sessionId=s1');
    await sseClient.stop();

    // Finding #6 + #8: UniversalHttpMcpHandler accepts camelCase Mcp-Param-* headers & bounds replayByPrefix map
    const srvWs = makeTmp('gv-mcp-r2-srv-');
    writeFileSync(join(srvWs, 'a.txt'), 'line1\nline2\n', 'utf8');
    const srvReg = new ToolRegistry();
    srvReg.register({
      name: 'echoLines',
      riskClass: 'read',
      description: 'Echo startLine',
      inputSchema: z.object({ startLine: z.number() }),
      describeActivity: () => ({ label: 'echo' }),
      execute: async (inp) => ({ ok: true, output: `start=${(inp as { startLine: number }).startLine}` }),
    });
    const handler = createUniversalHttpMcpHandler({
      tools: srvReg,
      workspaceRoot: srvWs,
      maxReplayEvents: 2,
    });
    try {
      // camelCase Mcp-Param-startLine (lowercased by Fetch Headers to mcp-param-startline) MUST match `startLine`
      const paramResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'echoLines',
            'Mcp-Param-startLine': '42',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echoLines', arguments: { startLine: 42 } } }),
        }),
      );
      expect(paramResp.status).toBe(200);
      const paramJson = (await paramResp.json()) as { result?: { content?: Array<{ text: string }> }; error?: unknown };
      expect(paramJson.error).toBeUndefined();
      expect(paramJson.result?.content?.[0]?.text).toBe('start=42');

      // Mismatched camelCase header value still fails with -32020
      const mismatchResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'echoLines',
            'Mcp-Param-startLine': '99',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echoLines', arguments: { startLine: 42 } } }),
        }),
      );
      const mismatchJson = (await mismatchResp.json()) as { error?: { code: number } };
      expect(mismatchJson.error?.code).toBe(-32020);

      // Bounded replayByPrefix: initialize session, send 4 SSE POSTs with maxReplayEvents=2 -> oldest prefix evicted
      const initR = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
        }),
      );
      const sid = initR.headers.get('mcp-session-id')!;
      expect(sid).toBeTruthy();
      const postIds: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const ssePost = await handler.handle(
          new Request('http://127.0.0.1:4321/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
            body: JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'ping', params: {} }),
          }),
        );
        const frame = await ssePost.text();
        const idMatch = /^id:\s*(\S+)/m.exec(frame);
        expect(idMatch?.[1]).toBeTruthy();
        postIds.push(idMatch![1]!);
      }
      // Retained recent prefix replays missed frame when client resumes from `<recentPrefix>:0`
      const recentPrefix = postIds[3]!.slice(0, postIds[3]!.lastIndexOf(':'));
      const replayRecent = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid, 'Last-Event-ID': `${recentPrefix}:0` },
        }),
      );
      expect(replayRecent.status).toBe(200);
      const recentReader = replayRecent.body!.getReader();
      const firstChunk = await recentReader.read();
      const replayedText = new TextDecoder().decode(firstChunk.value);
      expect(replayedText).toContain(`id: ${postIds[3]}`);
      expect(replayedText).toContain('"id":103');
      await recentReader.cancel().catch(() => {});
      recentReader.releaseLock();

      // Evicted oldest prefix replays ZERO frames when client resumes from `<oldestPrefix>:0`
      const oldestPrefix = postIds[0]!.slice(0, postIds[0]!.lastIndexOf(':'));
      const replayOld = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid, 'Last-Event-ID': `${oldestPrefix}:0` },
        }),
      );
      expect(replayOld.status).toBe(200);
      // Close session via DELETE so the SSE stream ends immediately without any clock sleep
      const delResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'DELETE',
          headers: { 'Mcp-Session-Id': sid },
        }),
      );
      expect(delResp.status).toBe(204);
      const evictedBody = await replayOld.text();
      expect(evictedBody).toBe('');
    } finally {
      handler.close();
    }

    // Finding #10: OAuth URLs with query strings on loopback/private hosts + redirect body cancel + cross-origin latest.resource guard
    const okLoopbackQuery = await assertSafeOAuthUrl('http://127.0.0.1:8080/oauth?tenant=acme', { allowHttp: true });
    expect(okLoopbackQuery.searchParams.get('tenant')).toBe('acme');
    const okPrivateQuery = await assertSafeOAuthUrl('https://127.0.0.1:8443/oauth?tenant=acme', {
      approvedPrivateHosts: new Set(['127.0.0.1']),
    });
    expect(okPrivateQuery.searchParams.get('tenant')).toBe('acme');

    let oauthRedirectCancelled = false;
    await expect(
      fetchSafeOAuthJson('http://127.0.0.1:8080/meta?tenant=acme', {
        allowHttp: true,
        fetchImpl: (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() { oauthRedirectCancelled = true; },
            }),
            { status: 302, headers: { location: 'https://evil.example/' } },
          )) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/points to another address \(HTTP 302\)/);
    expect(oauthRedirectCancelled).toBe(true);

    // Cross-origin `latest` from `loadLatestToken` MUST NOT hijack `active.tokenEndpoint`!
    const refreshEndpointsHit: string[] = [];
    const baseTok: McpOAuthTokenRecord = {
      accessToken: 'a1',
      tokenType: 'Bearer',
      refreshToken: 'r1',
      resource: 'http://127.0.0.1:8080/mcp',
      issuer: 'http://127.0.0.1:8080',
      clientId: 'c1',
      tokenEndpoint: 'http://127.0.0.1:8080/token',
      tokenEndpointAuthMethod: 'none',
    };
    const refreshedCross = await refreshMcpOAuthTokens(baseTok, 'http://127.0.0.1:8080/mcp', {
      allowHttp: true,
      loadLatestToken: async () => ({
        ...baseTok,
        resource: 'http://127.0.0.1:9999/other',
        tokenEndpoint: 'http://127.0.0.1:9999/hijack-token',
        refreshToken: 'r-hijack',
      }),
      fetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        refreshEndpointsHit.push(u);
        return Response.json({ access_token: 'a2', token_type: 'Bearer', refresh_token: 'r2', expires_in: 600 });
      }) as typeof fetch,
    });
    expect(refreshEndpointsHit).toEqual(['http://127.0.0.1:8080/token']);
    expect(refreshedCross.accessToken).toBe('a2');

    // Finding #13: edit-match hints.in_function handles TS object return types & does not swallow blocks after expression arrows
    const tsSrc = [
      'function foo(): { a: number } { const x = 1; return { a: x }; }',
      'function bar(): { a: number } { const x = 1; return { a: x }; }',
    ].join('\n');
    const tsEdit = await computeSingleEdit(tsSrc, {
      path: 'demo.ts',
      find: 'const x = 1;',
      replace: 'const x = 99;',
      hints: { in_function: 'foo' },
    });
    expect(tsEdit.status).toBe('applied');
    expect(tsEdit.updatedContent).toContain('function foo(): { a: number } { const x = 99;');
    expect(tsEdit.updatedContent).toContain('function bar(): { a: number } { const x = 1;');

    const arrowObjRet = 'const baz = (n: number): { a: number } => { const v = n; return { a: v }; };\n';
    const arrowEdit = await computeSingleEdit(arrowObjRet, {
      path: 'arrow.ts',
      find: 'const v = n;',
      replace: 'const v = n + 1;',
      hints: { in_function: 'baz' },
    });
    expect(arrowEdit.status).toBe('applied');
    expect(arrowEdit.updatedContent).toContain('const v = n + 1;');

    const exprArrowSrc = 'const inc = (n: number) => n + 1;\nfunction other() { const target = 42; return target; }\n';
    const exprArrowEdit = await computeSingleEdit(exprArrowSrc, {
      path: 'expr.ts',
      find: 'const target = 42;',
      replace: 'const target = 0;',
      hints: { in_function: 'inc' },
    });
    expect(exprArrowEdit.status).toBe('not_found');

    // Quotes in a regular expression or in text on the page must not carry the end of `a` into the next function.
    for (const [path, body] of [['quote.ts', "return s.replace(/'/g, '');"], ['quote.tsx', "return <p>Don't stop</p>;"], ['quote.vue', "return s.replace(/'/g, '');"]] as const) {
      const quoteEdit = await computeSingleEdit(`function a(s) {\n  ${body}\n}\nfunction b() {\n  const target = 'x';\n}\n`, {
        path,
        find: "const target = 'x';",
        replace: "const target = 'y';",
        hints: { in_function: 'a' },
      });
      expect(quoteEdit.status).toBe('not_found');
    }

    // A missing closing brace must not carry the end of `a` into the next function either, and can be added.
    for (const path of ['open.ts', 'open.vue']) {
      const open = (body: string) => `class C {\n  a() {\n    return x;\n${body}\n  b() {\n    return x;\n  }\n}\n`;
      const braceEdit = await computeSingleEdit(open(''), { path, find: 'return x;', replace: 'return x;\n  }', hints: { in_function: 'a' } });
      expect(braceEdit.updatedContent).toBe(open('  }\n'));
    }

    // Finding #14: auto-repair collectUnknownParameters catches Object.prototype keys (`toString`, `valueOf`)
    const protoHints = collectUnknownParameters(
      'read',
      { path: 'a.ts', toString: 'x', valueOf: 'y' },
      { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
    );
    expect(protoHints.length).toBe(2);
    expect(protoHints.some((h) => h.includes('toString'))).toBe(true);
    expect(protoHints.some((h) => h.includes('valueOf'))).toBe(true);

    // Finding #15: REPL GraphQL in-process eval enforces MAX_REPL_SCRIPT_BYTES on expression and bindings.schema
    const bigExpr = await runReplEval({
      runtime: 'graphql',
      expression: 'x'.repeat(MAX_REPL_SCRIPT_BYTES + 16),
      cwd: srvWs,
      workspaceRoot: srvWs,
    });
    expect(bigExpr.ok).toBe(false);
    expect(bigExpr.error).toMatch(/exceeds .* byte limit/i);

    const bigSchema = await runReplEval({
      runtime: 'graphql',
      expression: 'query { ok }',
      bindings: { schema: 's'.repeat(MAX_REPL_SCRIPT_BYTES + 16) },
      cwd: srvWs,
      workspaceRoot: srvWs,
    });
    expect(bigSchema.ok).toBe(false);
    expect(bigSchema.error).toMatch(/exceeds .* byte limit/i);

    // Finding #16: bundles.ts `git archive` disables HTTP redirects (`-c http.followRedirects=false`)
    let redirectTargetHit = false;
    const gitRedirectSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req): Response {
        const u = new URL(req.url);
        if (u.pathname.startsWith('/redirected')) {
          redirectTargetHit = true;
          return new Response('should never be reached', { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: `${u.origin}/redirected/repo.git` },
        });
      },
    });
    try {
      await expect(
        fetchAndVerifyBundle(
          {
            kind: 'git',
            location: `http://127.0.0.1:${gitRedirectSrv.port}/repo.git`,
            ref: 'main',
            sha256: '0'.repeat(64),
          },
          { allowLocalhostUrl: true },
        ),
      ).rejects.toThrow(BundlePinRefusal);
      expect(redirectTargetHit).toBe(false);
    } finally {
      gitRedirectSrv.stop(true);
    }
  });

  test('CodeIndex gitignore/canonical/O_NOFOLLOW, QuickJS DAG & OOM, MCP OAuth lock, SafeRegex edit, SQL REPL, MCP lifecycle, bundle channels, hygiene (#1-#4, #6-#8, #10)', async () => {
    // #1: CodeIndexStore.indexSingleFile canonicalization, folders of what is made or installed, nested .gitignore, and symlinked/oversized .gitignore
    const ws1 = makeTmp('gv-r3-codeidx-');
    mkdirSync(join(ws1, '.git'));
    mkdirSync(join(ws1, 'src', 'sub'), { recursive: true });
    mkdirSync(join(ws1, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(ws1, 'ignored_dir'), { recursive: true });
    writeFileSync(join(ws1, '.gitignore'), 'ignored_dir/\n*.secret.ts\n');
    writeFileSync(join(ws1, 'src', 'sub', '.gitignore'), 'nested-hidden.ts\n');
    writeFileSync(join(ws1, 'src', 'app.ts'), 'export function r3CanonicalFn() { return 42; }\n');
    writeFileSync(join(ws1, 'src', 'sub', 'nested-hidden.ts'), 'export const nestedSecret = "nope";\n');
    writeFileSync(join(ws1, 'src', 'leak.secret.ts'), 'export const topSecret = "nope";\n');
    writeFileSync(join(ws1, 'ignored_dir', 'file.ts'), 'export const dirSecret = "nope";\n');
    writeFileSync(join(ws1, 'node_modules', 'pkg', 'index.ts'), 'export const nm = 1;\n');

    const store1 = new CodeIndexStore({ workspaceRoot: ws1, dbPath: ':memory:' });
    try {
      expect(await store1.indexSingleFile('src/app.ts')).toBe('indexed');
      // Non-canonical variants must resolve to the same canonical path with zero duplicate rows
      expect(await store1.indexSingleFile('./src/../src/app.ts')).toBe('unchanged');
      expect(await store1.indexSingleFile('src//app.ts')).toBe('unchanged');
      expect((await store1.status()).fileCount).toBe(1);

      // A folder that Git doesn't ignore is part of the project, whatever its name
      mkdirSync(join(ws1, 'src', 'target'));
      writeFileSync(join(ws1, 'src', 'target', 'aim.ts'), 'export function aimAtTarget() { return 1; }\n');
      expect(await store1.indexSingleFile('src/target/aim.ts')).toBe('indexed');
      expect((await store1.buildFull()).indexedFiles).toBe(2); // the two .gitignore
      expect((await store1.status()).fileCount).toBe(4);
      expect((await store1.search('aimAtTarget')).hits[0]!.path).toBe('src/target/aim.ts');

      // Installed packages and root/nested .gitignore rules must skip
      expect(await store1.indexSingleFile('node_modules/pkg/index.ts')).toBe('skipped');
      expect(await store1.indexSingleFile('ignored_dir/file.ts')).toBe('skipped');
      expect(await store1.indexSingleFile('src/leak.secret.ts')).toBe('skipped');
      expect(await store1.indexSingleFile('src/sub/nested-hidden.ts')).toBe('skipped');

      // Updating .gitignore to ignore an already-indexed file must remove its existing chunks
      writeFileSync(join(ws1, '.gitignore'), 'ignored_dir/\n*.secret.ts\nsrc/app.ts\n');
      expect(await store1.indexSingleFile('src/app.ts')).toBe('skipped');
      expect((await store1.status()).fileCount).toBe(3);
    } finally {
      store1.close();
    }

    // A .gitignore that is a link doesn't count, as in Git. A large one does.
    const wsGi = makeTmp('gv-r3-gi-');
    mkdirSync(join(wsGi, '.git'));
    const outsideGi = join(makeTmp('gv-r3-gi-out-'), 'evil.gitignore');
    writeFileSync(outsideGi, '*.ts\n');
    symlinkSync(outsideGi, join(wsGi, '.gitignore'));
    writeFileSync(join(wsGi, 'keep.ts'), 'export const kept = 1;\n');
    mkdirSync(join(wsGi, 'big'), { recursive: true });
    writeFileSync(join(wsGi, 'big', '.gitignore'), `${'#'.repeat(260 * 1024)}\n*.ts\n`);
    writeFileSync(join(wsGi, 'big', 'left-out.ts'), 'export const leftOut = 2;\n');
    const storeGi = new CodeIndexStore({ workspaceRoot: wsGi, dbPath: ':memory:' });
    try {
      expect(await storeGi.indexSingleFile('keep.ts')).toBe('indexed');
      expect(await storeGi.indexSingleFile('big/left-out.ts')).toBe('skipped');
    } finally {
      storeGi.close();
    }

    // #2a: QuickJS codemode toQuickJSValue shared DAG marshaling + OOM deferred rejection (no hang)
    const sharedObj = { label: 'shared-dag', count: 7 };
    const cyclicObj: Record<string, unknown> = { tag: 'root' };
    cyclicObj['self'] = cyclicObj;
    const cmDag = await runCodemodeSandbox({
      code: `
        const dag = await tools.echo({ kind: 'dag' });
        const cyc = await tools.echo({ kind: 'cyc' });
        return {
          first: dag.first.label,
          second: dag.second.label,
          secondCount: dag.second.count,
          cycSelf: cyc.self,
        };
      `,
      toolDescriptors: [{ name: 'echo', description: 'echo', schema: {} }],
      useWorker: false,
      timeoutMs: 3_000,
      callTool: async (_name, args) => (args['kind'] === 'dag' ? { first: sharedObj, second: sharedObj } : cyclicObj),
    });
    expect(cmDag.ok).toBe(true);
    expect(cmDag.returnValue).toEqual({ first: 'shared-dag', second: 'shared-dag', secondCount: 7, cycSelf: '[Circular]' });

    // OOM or marshaling throw during toQuickJSValue in __gv_call_tool must reject/settle promptly instead of hanging until timeout
    const cmOom = await runCodemodeSandbox({
      code: `
        try {
          await tools.huge({});
          return 'not_caught';
        } catch (err) {
          return 'caught:' + String(err);
        }
      `,
      toolDescriptors: [{ name: 'huge', description: 'returns huge payload', schema: {} }],
      useWorker: false,
      maxMemoryMb: 16,
      timeoutMs: 3_000,
      callTool: async () => 'A'.repeat(17 * 1024 * 1024),
    });
    expect(cmOom.timedOut).not.toBe(true);
    expect(cmOom.ok).toBe(true);
    expect(String(cmOom.returnValue)).toMatch(/^caught:.*out of memory/i);

    const cmMarshalThrow = await runCodemodeSandbox({
      code: `
        try {
          await tools.bad({});
          return { caught: false };
        } catch (err) {
          return { caught: true, msg: String(err) };
        }
      `,
      toolDescriptors: [{ name: 'bad', description: 'returns throwing getter', schema: {} }],
      useWorker: false,
      timeoutMs: 3_000,
      callTool: async () => ({
        okProp: 'before-throw',
        get boom(): string {
          throw new Error('marshal-boom');
        },
      }),
    });
    expect(cmMarshalThrow.timedOut).not.toBe(true);
    expect(cmMarshalThrow.ok).toBe(true);
    expect((cmMarshalThrow.returnValue as { caught?: boolean; msg?: string })?.caught).toBe(true);
    expect((cmMarshalThrow.returnValue as { caught?: boolean; msg?: string })?.msg).toContain('marshal-boom');

    // #2b: QuickJS plugin sandbox toQuickJsValue shared DAG + bridgeAsyncUi OOM rejection (no hang)
    const plugDir = makeTmp('gv-r3-plug-');
    writeFileSync(
      join(plugDir, 'index.js'),
      `exports.activate = function(api) {
        api.registerTool('dag_check', {}, async (args) => {
          let uiCaught = false;
          try {
            await api.ui.input('big');
          } catch (_e) {
            uiCaught = true;
          }
          return {
            first: args.first && args.first.v,
            second: args.second && args.second.v,
            uiCaught,
          };
        });
      };`,
    );
    const loadedPlug = await loadLimitedPluginInSandbox({
      pluginId: 'r3-dag-plug',
      pluginDir: plugDir,
      entry: 'index.js',
      trustTier: 'limited',
      declaredCapabilities: ['register.tool'],
      memoryBytes: 4 * 1024 * 1024,
      timeoutMs: 3_000,
      host: {
        ui: {
          input: async () => 'B'.repeat(8 * 1024 * 1024),
        },
      },
    });
    try {
      const dagLeaf = { v: 'ok-dag' };
      const plugRes = (await loadedPlug.tools[0]!.execute({ first: dagLeaf, second: dagLeaf })) as {
        first?: string;
        second?: string;
        uiCaught?: boolean;
      };
      expect(plugRes.first).toBe('ok-dag');
      expect(plugRes.second).toBe('ok-dag');
      expect(plugRes.uiCaught).toBe(true);
    } finally {
      loadedPlug.dispose();
    }

    // #3: MCP OAuth rotating refresh-token file lock saves inside lock + forwards loadLatestToken (McpHttpClient & McpHttpSseClient)
    const lockDir = makeTmp('gv-r3-oauth-lock-');
    let persistedToken: McpOAuthTokenRecord = {
      accessToken: 'expired-tok-1',
      refreshToken: 'refresh-tok-1',
      tokenType: 'Bearer',
      resource: 'http://127.0.0.1:49991/mcp',
      issuer: 'http://127.0.0.1:49992',
      clientId: 'cid-lock',
      tokenEndpoint: 'http://127.0.0.1:49992/token',
      tokenEndpointAuthMethod: 'none',
    };
    let lockHeldDuringSave = false;
    let refreshPostCount = 0;
    const oauthLockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'http://127.0.0.1:49992/token') {
        refreshPostCount += 1;
        return Response.json({
          access_token: `rotated-access-${refreshPostCount}`,
          refresh_token: `rotated-refresh-${refreshPostCount}`,
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
      const hdrs = new Headers(init?.headers);
      if (hdrs.get('authorization') === 'Bearer expired-tok-1') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { id?: number };
      return Response.json({ jsonrpc: '2.0', id: parsed.id, result: { ok: true, auth: hdrs.get('authorization') } });
    }) as typeof fetch;

    const lockClient1 = new McpHttpClient(
      {
        id: 'oauth-lock-1',
        url: 'http://127.0.0.1:49991/mcp',
        cwd: tmpdir(),
        oauthToken: persistedToken,
        oauthOptions: {
          allowHttp: true,
          lockDir,
          loadLatestToken: () => persistedToken,
        },
        onOAuthTokenRefreshed: async (updated) => {
          const lockFiles = existsSync(lockDir) ? readdirSync(lockDir).filter((f) => f.endsWith('.lock')) : [];
          lockHeldDuringSave = lockFiles.length > 0;
          persistedToken = updated;
        },
      },
      oauthLockFetch,
    );
    const r1 = (await lockClient1.request('ping', {})) as { ok: boolean; auth: string };
    expect(r1.ok).toBe(true);
    expect(r1.auth).toBe('Bearer rotated-access-1');
    expect(lockHeldDuringSave).toBe(true);
    expect(refreshPostCount).toBe(1);

    // Second client still holding stale token must pick up persisted rotated token via loadLatestToken without calling token endpoint again!
    const lockClient2 = new McpHttpClient(
      {
        id: 'oauth-lock-2',
        url: 'http://127.0.0.1:49991/mcp',
        cwd: tmpdir(),
        oauthToken: { ...persistedToken, accessToken: 'expired-tok-1', refreshToken: 'refresh-tok-1' },
        oauthOptions: {
          allowHttp: true,
          lockDir,
          loadLatestToken: () => persistedToken,
        },
      },
      oauthLockFetch,
    );
    const r2 = (await lockClient2.request('ping', {})) as { ok: boolean; auth: string };
    expect(r2.auth).toBe('Bearer rotated-access-1');
    expect(refreshPostCount).toBe(1);

    // Also verify McpHttpSseClient forwards saveToken inside the lock + loadLatestToken
    let sseLockHeldDuringSave = false;
    let ssePersisted: McpOAuthTokenRecord = {
      ...persistedToken,
      accessToken: 'sse-expired-1',
      refreshToken: 'sse-refresh-1',
      resource: 'http://127.0.0.1:49993/sse',
    };
    const sseEncLock = new TextEncoder();
    const sseLockClient = new McpHttpSseClient(
      {
        id: 'sse-oauth-lock',
        url: 'http://127.0.0.1:49993/sse',
        cwd: tmpdir(),
        oauthToken: ssePersisted,
        oauthOptions: {
          allowHttp: true,
          lockDir,
          loadLatestToken: () => ssePersisted,
        },
        onOAuthTokenRefreshed: async (updated) => {
          const lockFiles = existsSync(lockDir) ? readdirSync(lockDir).filter((f) => f.endsWith('.lock')) : [];
          sseLockHeldDuringSave = lockFiles.length > 0;
          ssePersisted = updated;
        },
      },
      (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'http://127.0.0.1:49992/token') {
          return Response.json({
            access_token: 'sse-rotated-access',
            refresh_token: 'sse-rotated-refresh',
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
        const hdrs = new Headers(init?.headers);
        if ((init?.method ?? 'GET') === 'GET') {
          if (hdrs.get('authorization') === 'Bearer sse-expired-1') {
            return new Response('unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(sseEncLock.encode('event: endpoint\ndata: /messages\n\n'));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (body.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {} } });
        }
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    );
    await sseLockClient.start();
    expect(sseLockHeldDuringSave).toBe(true);
    expect(ssePersisted.accessToken).toBe('sse-rotated-access');
    await sseLockClient.stop();

    // #4a: edit-match.ts mode: 'regex' linear-time SafeRegex (zero ReDoS blowup + captures + multiline)
    const editCap = await computeSingleEdit('const foo = 1;\nconst bar = 2;\n', {
      find: '^const (\\w+) = (\\d+);$',
      replace: 'let $1 = $2;',
      occurrence: 'all',
      match: { mode: 'regex', multiline: true },
    });
    expect(editCap.status).toBe('applied');
    expect(editCap.replacements).toBe(2);
    expect(editCap.updatedContent).toBe('let foo = 1;\nlet bar = 2;\n');

    const editRedos = await computeSingleEdit(`${'a'.repeat(50)}!`, {
      find: '(a+)+$',
      replace: 'x',
      match: { mode: 'regex' },
    });
    expect(editRedos.status).toBe('not_found');

    const editLookahead = await computeSingleEdit('abc', {
      find: 'a(?=b)',
      replace: 'z',
      match: { mode: 'regex' },
    });
    expect(editLookahead.status).toBe('failed');

    // #6: SQL REPL comment stripping, CASE...END inside CREATE TRIGGER, __proto__ bindings, redacted describeActivity
    expect(splitSqlStatements("SELECT '-- keep'; -- trailing comment\n/* block comment */")).toEqual(["SELECT '-- keep'"]);
    const triggerSql = [
      'CREATE TABLE items (val INTEGER);',
      'CREATE TABLE log (msg TEXT);',
      'CREATE TRIGGER tr_case AFTER INSERT ON items BEGIN',
      "  INSERT INTO log(msg) VALUES (CASE WHEN NEW.val > 10 THEN 'big' ELSE 'small' END);",
      'END;',
      'INSERT INTO items VALUES (25);',
      'SELECT msg FROM log; -- trailing comment',
    ].join('\n');
    expect(splitSqlStatements(triggerSql).length).toBe(5);
    const sqlWs = makeTmp('gv-r3-sql-');
    const sqlRes = await runReplEval({
      runtime: 'sql',
      expression: triggerSql,
      bindings: JSON.parse('{"__proto__": {"polluted": true}, "unused": 1}') as Record<string, unknown>,
      cwd: sqlWs,
      workspaceRoot: sqlWs,
    });
    expect(sqlRes.ok).toBe(true);
    expect(sqlRes.output).toContain('"msg":"big"');

    const replTool = createReplTool();
    const act = replTool.describeActivity({
      mode: 'eval',
      runtime: 'javascript',
      expression: 'fetch("https://x", { headers: { Authorization: "Bearer tok_synthetic_9876543210" } })',
    });
    expect(act.label).not.toContain('tok_synthetic_9876543210');

    // #7: MCP client lifecycle: empty POST SSE throws, truncated JSON throws in both clients, McpHttpSseClient.start() cleans up, McpStdioPluginClient catches elicitation write error
    const emptySseFetch = (async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
      new Response('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as typeof fetch;
    const emptySseClient = new McpHttpClient(
      { id: 'empty-sse', url: 'https://mcp-empty.example.com/mcp', cwd: tmpdir() },
      emptySseFetch,
    );
    await expect(emptySseClient.request('tools/list', {})).rejects.toThrow(/ended the connection without an answer to "tools\/list"/);

    const makeOversizedJsonStream = (): ReadableStream<Uint8Array> => {
      const oneMb = new Uint8Array(1024 * 1024);
      oneMb.fill(0x20);
      let remaining = 17;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (remaining <= 0) {
            controller.close();
            return;
          }
          remaining -= 1;
          controller.enqueue(oneMb);
        },
      });
    };
    const truncHttpClient = new McpHttpClient(
      { id: 'trunc-http', url: 'https://mcp-trunc.example.com/mcp', cwd: tmpdir(), roomFor: () => false },
      (async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
        new Response(makeOversizedJsonStream(), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    );
    await expect(truncHttpClient.request('tools/list', {})).rejects.toThrow(/too large for the free memory/);

    // McpHttpSseClient: start() aborts SSE stream & clears messageEndpoint on initialize failure, and truncated inline 200 JSON throws
    let sseAbortedOnInitFail = false;
    const encR3 = new TextEncoder();
    const sseFailStartClient = new McpHttpSseClient(
      { id: 'sse-fail-start', url: 'https://mcp-ssefail.example.com/sse', cwd: tmpdir(), roomFor: () => false },
      (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if ((init?.method ?? 'GET') === 'GET') {
          init?.signal?.addEventListener('abort', () => { sseAbortedOnInitFail = true; });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encR3.encode('event: endpoint\ndata: /messages\n\n'));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (url.endsWith('/messages')) {
          return new Response(makeOversizedJsonStream(), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    );
    await expect(sseFailStartClient.start()).rejects.toThrow(/too large for the free memory/);
    expect(sseAbortedOnInitFail).toBe(true);
    expect(sseFailStartClient.getMessageEndpoint()).toBeUndefined();

    // McpStdioPluginClient: elicitation reply after child exits must not cause unhandled rejection
    const elicScript = join(makeTmp('gv-r3-stdio-'), 'server.ts');
    writeFileSync(
      elicScript,
      `
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of Bun.stdin.stream()) {
        buf += dec.decode(chunk, { stream: true });
        for (const line of buf.split('\\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 't', version: '1' } } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'elicitation/create', params: { message: 'q', requestedSchema: { type: 'object', properties: {} } } }) + '\\n');
            process.exit(0);
          }
        }
      }
      `,
    );
    let releaseElic!: () => void;
    const elicGate = new Promise<void>((resolve) => { releaseElic = resolve; });
    const stdioClient = new McpStdioPluginClient({
      id: 'stdio-elic-exit',
      command: ['bun', elicScript],
      cwd: tmpdir(),
      useBubblewrap: false,
      onElicitation: async () => {
        await elicGate;
        return { action: 'accept', content: {} };
      },
    });
    await stdioClient.start();
    releaseElic();
    await stdioClient.stop();

    // #8: planBundleActivation gates `channels` on `'register.channel'` runtime capability
    const bundleBase = {
      schemaVersion: 1 as const,
      kind: 'plugin' as const,
      id: 'chan-bundle',
      name: 'Channel Bundle',
      version: '1.0.0',
      description: 'test',
      author: 'tester',
      capabilities: {
        runtime: ['register.tool' as const],
        tools: ['ping'],
        hooks: [],
        configDomains: [],
        channels: ['slack'],
      },
    };
    expect(planBundleActivation(bundleBase, { trustTier: 'limited' }).activeCapabilities.channels).toEqual([]);
    expect(planBundleActivation(bundleBase, { trustTier: 'trusted' }).activeCapabilities.channels).toEqual([]);
    const bundleWithChannelCap = {
      ...bundleBase,
      capabilities: {
        ...bundleBase.capabilities,
        runtime: ['register.tool' as const, 'register.channel' as const],
      },
    };
    expect(planBundleActivation(bundleWithChannelCap, { trustTier: 'limited' }).activeCapabilities.channels).toEqual(['slack']);
    expect(planBundleActivation(bundleWithChannelCap, { trustTier: 'untrusted' }).activeCapabilities.channels).toEqual([]);

    // #10a: serveOperatorMcp writes JSON-RPC -32600 directly on oversized lines without huge allocation
    const stdioWritten: string[] = [];
    const oversizedInput = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encR3.encode(`${'a'.repeat(128)}\n`));
        controller.close();
      },
    });
    await serveOperatorMcp(oversizedInput, {
      workspaceRoot: sqlWs,
      tools: new ToolRegistry(),
      maxLineChars: 64,
      writeLine: (line) => { stdioWritten.push(line); },
    });
    expect(stdioWritten.length).toBe(1);
    const oversizedErr = JSON.parse(stdioWritten[0]!) as { error?: { code?: number } };
    expect(oversizedErr.error?.code).toBe(-32600);

    // #10b: SseFrameParser does not re-emit empty events with sticky lastId on repeated blank lines
    const sseParser = new SseFrameParser();
    const frames = [
      ...sseParser.push('id: 42\ndata: hello\n\n\n\n'),
      ...sseParser.push('data: world\n\n'),
      ...sseParser.flush(),
    ];
    expect(frames).toEqual([
      { event: 'message', data: 'hello', id: '42' },
      { event: 'message', data: 'world', id: '42' },
    ]);

    // #10c: runCodemodeSandbox fast-paths pre-aborted AbortSignal without spawning a Worker
    const preAborted = new AbortController();
    preAborted.abort();
    const fastAbortRes = await runCodemodeSandbox({
      code: 'while (true) {}',
      toolDescriptors: [],
      useWorker: true,
      signal: preAborted.signal,
      callTool: async () => ({}),
    });
    expect(fastAbortRes.ok).toBe(false);
    expect(fastAbortRes.aborted).toBe(true);
  });

  test('MCP TTL/replay, QuickJS deadline & guards, REPL, McpHttpClient races, CodeIndex stale binary/size, tar parity, SafeRegex edit (#2, #3, #5-#7, #11-#12)', async () => {
    const ws = makeTmp('gv-r4-ws-');

    // #2: a session ends once nothing runs or is open in it for sessionTtlMs, for POST, GET, DELETE and legacy /messages
    let fakeNow = 1_000_000;
    const longTools = new ToolRegistry();
    const longBegun = Promise.withResolvers<void>();
    const longMayEnd = Promise.withResolvers<void>();
    longTools.register({
      name: 'long',
      riskClass: 'read',
      description: 'Works for a long time',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'long' }),
      execute: async (_inp, ctx) => {
        longBegun.resolve();
        await longMayEnd.promise;
        return { ok: true, output: ctx.signal?.aborted ? 'aborted' : 'finished' };
      },
    });
    const ttlHandler = createUniversalHttpMcpHandler({
      tools: longTools,
      workspaceRoot: ws,
      sessionTtlMs: 5_000,
      now: () => fakeNow,
    });
    const ping = (sid: string): Promise<Response> => ttlHandler.handle(
      new Request('http://127.0.0.1:4321/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
      }),
    );
    try {
      const initStreamable = await ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
        }),
      );
      const streamableSid = initStreamable.headers.get('mcp-session-id')!;
      expect(streamableSid).toBeTruthy();

      // A call that takes longer than an idle session may stay runs to its end
      const longCall = ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': streamableSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'long', arguments: {} } }),
        }),
      );
      await longBegun.promise;
      fakeNow += 60_000;
      expect(ttlHandler.getActiveSessionCount()).toBe(1);
      longMayEnd.resolve();
      expect(await (await longCall).text()).toContain('finished');

      // So does a stream that is quiet for longer than that
      const liveSse = await ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': streamableSid },
        }),
      );
      expect(liveSse.status).toBe(200);

      // Open legacy SSE session
      const legacySse = await ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp/sse', { method: 'GET' }),
      );
      expect(legacySse.status).toBe(200);
      const legacySid = legacySse.headers.get('mcp-session-id')!;
      expect(legacySid).toBeTruthy();
      expect(ttlHandler.getActiveSessionCount()).toBe(2);

      fakeNow += 60_000;
      expect((await ping(streamableSid)).status).toBe(200);
      expect(ttlHandler.getActiveSessionCount()).toBe(2);

      // Once both streams are closed nothing is open any more, and the time counts from there
      await liveSse.body?.cancel();
      await legacySse.body?.cancel();
      expect((await ping(streamableSid)).status).toBe(200);
      fakeNow += 5_001;
      expect((await ping(streamableSid)).status).toBe(404);

      const getExpired = await ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': streamableSid },
        }),
      );
      expect(getExpired.status).toBe(404);

      const delExpired = await ttlHandler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'DELETE',
          headers: { 'Mcp-Session-Id': streamableSid },
        }),
      );
      expect(delExpired.status).toBe(404);

      const legacyMsgExpired = await ttlHandler.handle(
        new Request(`http://127.0.0.1:4321/mcp/messages?sessionId=${encodeURIComponent(legacySid)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }),
        }),
      );
      expect(legacyMsgExpired.status).toBe(404);
      expect(ttlHandler.getActiveSessionCount()).toBe(0);
    } finally {
      ttlHandler.close();
    }

    // #3: QuickJS plugin sandbox activeDeadline try/finally + non-null object & trimmed string guards
    const plugDir = makeTmp('gv-r4-plug-');
    writeFileSync(
      join(plugDir, 'index.js'),
      `exports.activate = function(api) {
        api.registerTool('echo_val', {}, (args) => ({ ok: true, v: args && args.v }));
        api.registerCommand('say', 'say cmd', (args, io) => {
          io.print('said:' + args);
          return 'ok:' + args;
        });
      };`,
    );
    const plug = await loadLimitedPluginInSandbox({
      pluginId: 'r4-deadline-plug',
      pluginDir: plugDir,
      entry: 'index.js',
      trustTier: 'limited',
      declaredCapabilities: ['register.tool', 'register.command'],
      memoryBytes: 4 * 1024 * 1024,
      timeoutMs: 1_500,
    });
    try {
      // Throwing getter during callVmFunction argument marshaling must NOT brick subsequent calls
      await expect(
        plug.tools[0]!.execute({
          get boom(): string {
            throw new Error('host-getter-boom');
          },
        }),
      ).rejects.toThrow(/host-getter-boom/);

      // OOM during callVmFunction argument marshaling must NOT brick subsequent calls
      await expect(
        plug.tools[0]!.execute({ v: 'X'.repeat(6 * 1024 * 1024) }),
      ).rejects.toThrow(/out of memory/i);

      // OOM during registerCommand.execute args marshaling must NOT brick subsequent calls
      await expect(
        plug.commands[0]!.execute('Y'.repeat(6 * 1024 * 1024), () => {}),
      ).rejects.toThrow(/out of memory/i);

      // Subsequent valid calls MUST still succeed cleanly (activeDeadline restored & partial handles freed)
      expect(await plug.tools[0]!.execute({ v: 123 })).toEqual({ ok: true, v: 123 });
      const lines: string[] = [];
      expect(await plug.commands[0]!.execute('hello', (l) => lines.push(l))).toBe('ok:hello');
      expect(lines).toEqual(['said:hello']);
    } finally {
      plug.dispose();
    }

    // Null/undefined names and null descriptors across registration APIs must be cleanly rejected, not coerced to "null"/"undefined"
    const guardPlugDir = makeTmp('gv-r4-guard-plug-');
    writeFileSync(
      join(guardPlugDir, 'index.js'),
      `exports.activate = function(api) {
        const checks = [
          () => api.registerCommand(undefined, 'd', () => {}),
          () => api.registerCommand(null, 'd', () => {}),
          () => api.registerTool(undefined, {}, () => {}),
          () => api.registerTool(null, {}, () => {}),
          () => api.registerProvider(undefined, { baseURL: 'https://api.example.com', models: ['m'] }),
          () => api.registerProvider('p', null),
          () => api.registerVirtualModel(null),
          () => api.registerVirtualModel({ id: undefined, route: () => ({}) }),
          () => api.registerGatewayMethod(null, () => {}),
          () => api.registerChannelPlugin(null),
          () => api.registerChannelPlugin({ id: undefined, surface: 's', webhookPath: '/w', handleWebhook: () => {} }),
          () => api.registerHook(undefined, { type: 'callback', callback: () => {} }),
          () => api.registerHook('turn.start', null),
          () => api.registerPanel(null),
          () => api.registerPanel({ id: undefined, title: 'T', render: () => '' }),
          () => api.registerPanel({ id: 'p', title: null, render: () => '' }),
          () => api.onEvent(undefined, () => {}),
          () => api.onEvent(null, () => {}),
        ];
        const results = [];
        for (let i = 0; i < checks.length; i++) {
          let threw = false;
          try {
            checks[i]();
          } catch (_e) {
            threw = true;
          }
          results.push(threw);
        }
        api.registerTool('check_results', {}, () => results);
      };`,
    );
    const guardPlug = await loadLimitedPluginInSandbox({
      pluginId: 'r4-guard-plug',
      pluginDir: guardPlugDir,
      entry: 'index.js',
      trustTier: 'limited',
      declaredCapabilities: [
        'register.command',
        'register.tool',
        'register.provider',
        'register.gateway',
        'register.channel',
        'register.hook',
        'register.panel',
      ],
    });
    try {
      const results = (await guardPlug.tools[0]!.execute({})) as boolean[];
      expect(results.length).toBe(18);
      expect(results.every(Boolean)).toBe(true);
      expect(guardPlug.commands.length).toBe(0);
      expect(guardPlug.panels.length).toBe(0);
      expect(guardPlug.hooks.length).toBe(0);
      expect(guardPlug.tools.map((t) => t.name)).toEqual(['check_results']);
    } finally {
      guardPlug.dispose();
    }

    // Plugin with `exports.default = null` or `module.exports = null` must not crash activation
    const nullDefDir = makeTmp('gv-r4-nulldef-');
    writeFileSync(join(nullDefDir, 'index.js'), 'exports.default = null;\n');
    const nullDefPlug = await loadLimitedPluginInSandbox({
      pluginId: 'r4-nulldef',
      pluginDir: nullDefDir,
      trustTier: 'untrusted',
    });
    nullDefPlug.dispose();

    // #5: REPL graphql runtime & history mode
    const customSecret = 'gv-r4-repl-top-secret-value-998877';
    const gqlOk = await runReplEval({
      runtime: 'graphql',
      expression: `query { secret(token: "${customSecret}") }`,
      cwd: ws,
      workspaceRoot: ws,
    });
    expect(gqlOk.ok).toBe(true);
    expect(gqlOk.output).toContain(customSecret);

    const gqlErr = await runReplEval({
      runtime: 'graphql',
      expression: `query { ${customSecret} !!! }`,
      cwd: ws,
      workspaceRoot: ws,
    });
    expect(gqlErr.ok).toBe(false);
    expect(gqlErr.error).toBeDefined();

    const histStore = new ReplHistoryStore();
    const replTool = createReplTool(histStore);
    const replCtx = {
      sessionId: 's-r4-repl',
      workspaceRoot: ws,
      signal: new AbortController().signal,
    };
    await replTool.execute(
      { mode: 'eval', runtime: 'graphql', expression: `query { ping(auth: "${customSecret}") }` },
      replCtx,
    );
    const histRead = await replTool.execute({ mode: 'history' }, replCtx);
    expect(histRead.ok).toBe(true);
    expect(histRead.output).toContain(customSecret);

    // #6a: McpHttpClient concurrent 404 double-renewal race -> single initialize renewal for both in-flight requests
    let activeSession = 'sess_initial_123456';
    let initCalls = 0;
    let releaseReq2Response!: () => void;
    const req2Hold = new Promise<void>((r) => { releaseReq2Response = r; });
    let req2Started = false;
    const concurrentClient = new McpHttpClient(
      {
        id: 'r4-concurrent-404',
        url: 'http://127.0.0.1:49981/mcp',
        cwd: ws,
        preferredProtocolVersion: '2025-11-25',
      },
      (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const hdrs = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string; params?: { tag?: string } };
        if (body.method === 'initialize') {
          initCalls += 1;
          activeSession = `sess_renewed_${initCalls}_abcdef`;
          return Response.json(
            { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: {} } },
            { status: 200, headers: { 'Mcp-Session-Id': activeSession } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        const sentSid = hdrs.get('mcp-session-id');
        if (sentSid === 'sess_renewed_1_abcdef') {
          // Simulate req2 getting its stale 404 AFTER req1 already finished renewing to sess_renewed_2_abcdef
          if (body.params?.tag === 'req2') {
            req2Started = true;
            await req2Hold;
          }
          return new Response('Session Not Found', { status: 404 });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tag: body.params?.tag, sid: sentSid } });
      }) as typeof fetch,
    );
    await concurrentClient.start();
    expect(initCalls).toBe(1);
    const p1 = concurrentClient.request('ping', { tag: 'req1' });
    const p2 = concurrentClient.request('ping', { tag: 'req2' });
    // Wait until req1 finishes renewing to sess_renewed_2_abcdef, then release req2's stale 404
    const res1 = (await p1) as { tag: string; sid: string };
    expect(req2Started).toBe(true);
    releaseReq2Response();
    const res2 = (await p2) as { tag: string; sid: string };
    expect(initCalls).toBe(2); // Initial start (1) + EXACTLY ONE renewal (2), never a double renewal (3)!
    expect(res1.sid).toBe('sess_renewed_2_abcdef');
    expect(res2.sid).toBe('sess_renewed_2_abcdef');

    // #6b: openStandaloneSseStream calls parser.flush() for unterminated final SSE frame
    const postedReplies: Array<Record<string, unknown>> = [];
    const sseEncR4 = new TextEncoder();
    let standaloneFetches = 0;
    const flushClient = new McpHttpClient(
      {
        id: 'r4-sse-flush',
        url: 'http://127.0.0.1:49982/mcp',
        cwd: ws,
        preferredProtocolVersion: '2025-11-25',
        onElicitation: async () => ({ action: 'accept', content: { ok: true } }),
      },
      (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? 'GET') === 'GET') {
          standaloneFetches += 1;
          if (standaloneFetches > 1) return new Response('Method Not Allowed', { status: 405 });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                // Intentionally NO trailing blank line (\n\n): only delivered if parser.flush() runs!
                controller.enqueue(
                  sseEncR4.encode(
                    'id: standalone:1\ndata: {"jsonrpc":"2.0","id":77,"method":"elicitation/create","params":{"message":"Confirm","requestedSchema":{"type":"object","properties":{"ok":{"type":"boolean"}}}}}',
                  ),
                );
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (body['method'] === 'initialize') {
          return Response.json(
            { jsonrpc: '2.0', id: body['id'], result: { protocolVersion: '2025-11-25', capabilities: {} } },
            { status: 200, headers: { 'Mcp-Session-Id': 'sess_flush_123456' } },
          );
        }
        if (body['id'] === 77) {
          postedReplies.push(body);
          return new Response(null, { status: 202 });
        }
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    );
    await flushClient.start();
    await flushClient.openStandaloneSseStream();
    expect(postedReplies.some((r) => r['id'] === 77)).toBe(true);
    await flushClient.stop();

    // #6c: Step-3 legacy SSE fallback forwards refreshed `this.oauthToken` to McpHttpSseClient
    let sseGetAuthHeader = '';
    const fallbackOauthClient = new McpHttpClient(
      {
        id: 'r4-step3-oauth',
        url: 'http://127.0.0.1:49983/mcp',
        cwd: ws,
        oauthToken: {
          accessToken: 'stale-step1-tok',
          refreshToken: 'rt-step1',
          tokenType: 'Bearer',
          resource: 'http://127.0.0.1:49983/mcp',
          issuer: 'http://127.0.0.1:49983/auth',
          clientId: 'cid-step3',
          tokenEndpoint: 'http://127.0.0.1:49983/token',
          tokenEndpointAuthMethod: 'none',
        },
        oauthOptions: { allowHttp: true, approvedPrivateHosts: new Set(['127.0.0.1']) },
      },
      (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const hdrs = new Headers(init?.headers);
        if (url === 'http://127.0.0.1:49983/token') {
          return Response.json({ access_token: 'fresh-step3-tok', refresh_token: 'rt-step3-new', token_type: 'Bearer', expires_in: 3600 });
        }
        if ((init?.method ?? 'GET') === 'GET') {
          sseGetAuthHeader = hdrs.get('authorization') ?? '';
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(sseEncR4.encode('event: endpoint\ndata: /messages\n\n'));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (url.endsWith('/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
          if (body.method === 'initialize') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {} } });
          }
          return new Response(null, { status: 202 });
        }
        // Step 1/2 POST /mcp: 401 on stale token -> triggers refresh -> 405 on fresh token -> triggers Step 3 SSE fallback
        if (hdrs.get('authorization') === 'Bearer stale-step1-tok') {
          return new Response('unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
        }
        return new Response('Method Not Allowed', { status: 405 });
      }) as typeof fetch,
    );
    await fallbackOauthClient.start();
    expect(sseGetAuthHeader).toBe('Bearer fresh-step3-tok');
    await fallbackOauthClient.stop();

    // #7: CodeIndexStore removes stale chunks when an indexed file becomes binary
    const idxWs = makeTmp('gv-r4-codeidx-');
    mkdirSync(join(idxWs, 'src'), { recursive: true });
    writeFileSync(join(idxWs, 'src', 'morph.ts'), 'export function r4MorphFn() { return 1; }\n', 'utf8');
    const idxStore = new CodeIndexStore({ workspaceRoot: idxWs, dbPath: ':memory:' });
    try {
      expect(await idxStore.indexSingleFile('src/morph.ts')).toBe('indexed');
      expect((await idxStore.status()).fileCount).toBe(1);

      // Overwrite with binary content -> indexSingleFile must remove stale chunks
      writeFileSync(join(idxWs, 'src', 'morph.ts'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      expect(await idxStore.indexSingleFile('src/morph.ts')).toBe('skipped');
      expect(await idxStore.status()).toMatchObject({ fileCount: 0, chunkCount: 0 });

      // Same via buildFull()
      writeFileSync(join(idxWs, 'src', 'morph.ts'), 'export function r4BuildFullFn() { return 3; }\n', 'utf8');
      const b1 = await idxStore.buildFull();
      expect(b1.indexedFiles).toBe(1);
      expect((await idxStore.status()).fileCount).toBe(1);
      writeFileSync(join(idxWs, 'src', 'morph.ts'), Buffer.from([0x00, 0xff, 0x00, 0xaa]));
      const b2 = await idxStore.buildFull();
      expect(b2.skipped.binary).toBe(1);
      expect(b2.removedFiles).toBe(1);
      expect((await idxStore.status()).fileCount).toBe(0);
    } finally {
      idxStore.close();
    }

    // #11: unpackBundleArchive tar parity (trailing slash on file, repeated ././ stripping, dir ancestor conflict)
    const r4Manifest = JSON.stringify({
      schemaVersion: 1,
      id: 'tar-parity',
      name: 'Tar Parity',
      version: '1.0.0',
      description: 'test',
      kind: 'plugin',
      author: 'tester',
      capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
    });
    const buildRawTar = (items: ReadonlyArray<{ readonly name: string; readonly typeFlag: string; readonly data?: string }>): Uint8Array => {
      const enc = new TextEncoder();
      const blocks: Uint8Array[] = [];
      for (const item of items) {
        const payload = enc.encode(item.data ?? '');
        const h = new Uint8Array(512);
        h.set(enc.encode(item.name), 0);
        h.set(enc.encode('0000644\0'), 100);
        h.set(enc.encode('0000000\0'), 108);
        h.set(enc.encode('0000000\0'), 116);
        h.set(enc.encode(`${payload.byteLength.toString(8).padStart(11, '0')}\0`), 124);
        h.set(enc.encode('00000000000\0'), 136);
        h.fill(32, 148, 156);
        h[156] = item.typeFlag.charCodeAt(0);
        h.set(enc.encode('ustar\0'), 257);
        h.set(enc.encode('00'), 263);
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += h[i]!;
        h.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
        blocks.push(h);
        if (payload.byteLength > 0) {
          const pad = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512);
          pad.set(payload, 0);
          blocks.push(pad);
        }
      }
      blocks.push(new Uint8Array(1024));
      const total = blocks.reduce((a, b) => a + b.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const b of blocks) {
        out.set(b, off);
        off += b.byteLength;
      }
      return out;
    };

    // Repeated `././` prefixes strip cleanly
    const dottedTar = buildRawTar([
      { name: '././goodvibes-bundle.json', typeFlag: '0', data: r4Manifest },
      { name: './././index.js', typeFlag: '0', data: 'exports.activate = () => {};' },
    ]);
    const unpackedDotted = unpackBundleArchive(dottedTar);
    expect(unpackedDotted.files.has('index.js')).toBe(true);

    // Regular file ending with `/` must be refused
    const fileSlashTar = buildRawTar([
      { name: 'goodvibes-bundle.json', typeFlag: '0', data: r4Manifest },
      { name: 'sneaky/', typeFlag: '0', data: 'not a dir' },
    ]);
    expect(() => unpackBundleArchive(fileSlashTar)).toThrow(/ending with "\/"/i);

    // Directory entry whose ancestor prefix collides with an existing file must be refused
    const dirConflictTar = buildRawTar([
      { name: 'goodvibes-bundle.json', typeFlag: '0', data: r4Manifest },
      { name: 'foo', typeFlag: '0', data: 'i am a file' },
      { name: 'foo/bar/', typeFlag: '5' },
    ]);
    expect(() => unpackBundleArchive(dirConflictTar)).toThrow(/conflicts with file/i);

    // #12: edit-match.ts regex mode supports 240-char and 20-capture-group SafeRegex patterns without wrapper overhead
    const pat240 = `${'a'.repeat(235)}(\\d+)`;
    expect(pat240.length).toBe(240);
    const edit240 = await computeSingleEdit(`prefix ${'a'.repeat(235)}42 suffix`, {
      find: pat240,
      replace: 'REPLACED:$1',
      match: { mode: 'regex' },
    });
    expect(edit240.status).toBe('applied');
    expect(edit240.updatedContent).toBe('prefix REPLACED:42 suffix');

    const pat20 = Array.from({ length: 20 }, (_, i) => `(${String.fromCharCode(97 + i)})`).join('');
    const edit20 = await computeSingleEdit('XXabcdefghijklmnopqrstYY', {
      find: pat20,
      replace: '$1-$20',
      match: { mode: 'regex' },
    });
    expect(edit20.status).toBe('applied');
    expect(edit20.updatedContent).toBe('XXa-tYY');
  });
});
