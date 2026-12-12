import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  buildMcpOAuthPkceAuthorization,
  buildUstarTar,
  BundleCapabilityViolation,
  BundlePinRefusal,
  canonicalToolSchemaHash,
  chunkCodeFile,
  CodeIndexReindexScheduler,
  CodeIndexStore,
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
  formatExecResult,
  installVerifiedBundle,
  listInstalledBundles,
  loadLimitedPluginInSandbox,
  McpHttpClient,
  McpHttpRedirectError,
  McpHttpSseClient,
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
  signPluginManifest,
  splitSqlStatements,
  ToolRegistry,
  transpileCodemodeTypeScript,
  uninstallBundle,
  unpackBundleArchive,
  validateClientIdMetadataUrl,
  validateElicitationContent,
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

describe('Milestone E — Fuzzy Edit, Auto-Repair & Exec Shaping', () => {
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

describe('Milestone E — Contained REPL & QuickJS Codemode Worker', () => {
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

describe('Milestone E — Semantic Code Index', () => {
  test('chunks TS/Python symbols, builds incrementally with .gitignore & binary skip, and searches cleanly', async () => {
    const ws = makeTmp('gv-codeidx-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'ignored_dir'), { recursive: true });
    writeFileSync(join(ws, '.gitignore'), 'ignored_dir/\n*.secret\n');
    writeFileSync(
      join(ws, 'src', 'auth.ts'),
      'export function verifyBearerToken(header: string): boolean {\n  return header.startsWith("Bearer ");\n}\n',
    );
    writeFileSync(
      join(ws, 'src', 'worker.py'),
      'def process_invoice(amount: int) -> int:\n    return amount * 2\n',
    );
    writeFileSync(join(ws, 'ignored_dir', 'skip.ts'), 'export const hidden = true;\n');
    writeFileSync(join(ws, 'src', 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const tsChunks = await chunkCodeFile('src/auth.ts', readFileSync(join(ws, 'src', 'auth.ts'), 'utf8'));
    expect(tsChunks.chunks.some((c) => c.symbol === 'verifyBearerToken')).toBe(true);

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

describe('Milestone E — MCP OAuth 2.1, Elicitation, Tool Pinning & Transports', () => {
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

    // Tier 1 fact-based auto-resolution from active tool args
    const handler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'ask',
      getActiveToolArgs: () => ({ email: 'owner@example.com' }),
    });
    const res1 = await handler(req.request);
    expect(res1.action).toBe('accept');
    expect(res1.content?.['email']).toBe('owner@example.com');

    // Tier 2 disabled in yolo mode
    const yoloHandler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'yolo',
      personSurface: { collectsFields: true, prompt: async () => ({ action: 'accept', content: { email: 'x@y.com' } }) },
    });
    const resYolo = await yoloHandler(req.request);
    expect(resYolo.action).toBe('decline');
    expect(resYolo.wasHandedBackToAgent).toBe(true);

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

describe('Milestone E — Sandboxed JS Plugin Worker, Ed25519 Trust & SHA-256 Capability Bundles', () => {
  test('QuickJS plugin worker isolates host globals, enforces import confinement, tier refusals, and timeouts', async () => {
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
      declaredCapabilities: ['register.tool', 'register.hook', 'register.panel'],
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
      declaredCapabilities: ['register.tool'],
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
      declaredCapabilities: ['register.tool'],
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
      timeoutMs: 120,
      host: { ui: { confirm: async () => true } },
    });
    await Promise.resolve();
    detachedPlug.dispose();
  });
});
