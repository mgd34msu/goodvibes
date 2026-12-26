import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  assertSafeOAuthUrl,
  buildUstarTar,
  CodeIndexStore,
  createBuiltinCoreTools,
  createUniversalHttpMcpHandler,
  EmbeddingProviderRegistry,
  installVerifiedBundle,
  listInstalledBundles,
  MAX_REPL_HISTORY_ERROR_CHARS,
  MAX_REPL_HISTORY_EXPRESSION_CHARS,
  MAX_REPL_HISTORY_RESULT_CHARS,
  MAX_REPL_SCRIPT_BYTES,
  McpHttpClient,
  McpHttpSseClient,
  McpStdioPluginClient,
  PluginRuntimeHost,
  PluginTrustStore,
  refreshMcpOAuthTokens,
  ReplHistoryStore,
  runReplEval,
  serveOperatorMcp,
  signPluginManifest,
  ToolRegistry,
  uninstallBundle,
  unpackBundleArchive,
  validatePluginSignature,
  type BundleCapabilities,
  type BundleKind,
  type EmbeddingProvider,
  type McpOAuthTokenRecord,
} from './index.ts';
import { BundleActivationLoader } from './plugins/bundle-activation.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function installTestBundle(params: {
  readonly ecosystemDir: string;
  readonly id: string;
  readonly kind: BundleKind;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly capabilities?: Partial<BundleCapabilities>;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}): ReturnType<typeof installVerifiedBundle> {
  const version = params.version ?? '1.0.0';
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: params.name ?? params.id,
    version,
    description: params.description ?? `Test ${params.kind} ${params.id}`,
    kind: params.kind,
    author: 'goodvibes-test',
    capabilities: {
      runtime: params.capabilities?.runtime ?? [],
      tools: params.capabilities?.tools ?? [],
      hooks: params.capabilities?.hooks ?? [],
      configDomains: params.capabilities?.configDomains ?? [],
      channels: params.capabilities?.channels ?? [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    ...params.files,
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  return installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${params.kind}-${params.id}-${version}.tar`, sha256 },
    sha256,
    ecosystemDir: params.ecosystemDir,
    trustTier: 'untrusted',
  });
}

describe('Core tools, REPL, and CodeIndex hardening', () => {
  test('web_search DuckDuckGo linear anchor parser handles "/" inside <a> tags without looping', async () => {
    const dir = makeTempDir('gv-ddg-slash-');
    try {
      const ddgHtml = [
        '<html><body>',
        '<a href="https://self-closing.example/" />',
        '<a / class="result__a" href="https://example.org/one" / >First Result</a>',
        '<a class="result__a" href="https://example.org/two">Second Result</a>',
        '</body></html>',
      ].join('\n');

      const reg = new ToolRegistry();
      reg.registerAll(
        createBuiltinCoreTools({
          env: { PATH: process.env['PATH'] },
          fetchImpl: (async () => new Response(ddgHtml, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch,
          dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        }),
      );
      const res = await reg.get('web_search')!.execute(
        { query: 'slash anchor test' },
        { sessionId: 's-ddg', workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain('Second Result');
      expect(res.output).toContain('https://example.org/two');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bg_exec enforces assertSafeWorkspaceDir and refuses GoodVibes product home and /tmp even without OS containment', async () => {
    const reg = new ToolRegistry();
    reg.registerAll(createBuiltinCoreTools({ env: { PATH: process.env['PATH'] } }));
    const bgTool = reg.get('bg_exec')!;

    const prodHome = join(homedir(), '.goodvibes', 'v4');
    await expect(
      bgTool.execute(
        { action: 'start', command: 'echo hi' },
        {
          sessionId: 's-bg-prod',
          workspaceRoot: prodHome,
          signal: new AbortController().signal,
          hasOsContainment: () => false,
        },
      ),
    ).rejects.toThrow(/GoodVibes product home/i);

    await expect(
      bgTool.execute(
        { action: 'start', command: 'echo hi' },
        {
          sessionId: 's-bg-tmp',
          workspaceRoot: '/tmp',
          signal: new AbortController().signal,
          hasOsContainment: () => false,
        },
      ),
    ).rejects.toThrow(/system root/i);
  });

  test('REPL enforces pre-parse byte caps on expression and bindings across runtimes and bounds ReplHistoryStore payloads', async () => {
    const dir = makeTempDir('gv-repl-caps-');
    try {
      const hugeExpr = '1+'.repeat(Math.ceil((MAX_REPL_SCRIPT_BYTES + 1024) / 2)) + '1';
      for (const runtime of ['javascript', 'typescript', 'python', 'sql', 'graphql'] as const) {
        const resExpr = await runReplEval({
          runtime,
          expression: hugeExpr,
          cwd: dir,
          workspaceRoot: dir,
        });
        expect(resExpr.ok).toBe(false);
        expect(resExpr.error).toMatch(/exceeds .* byte limit/i);

        const resBindings = await runReplEval({
          runtime,
          expression: runtime === 'sql' ? 'SELECT 1' : runtime === 'graphql' ? '{ __typename }' : '1 + 1',
          bindings: { payload: 'x'.repeat(MAX_REPL_SCRIPT_BYTES + 512) },
          cwd: dir,
          workspaceRoot: dir,
        });
        expect(resBindings.ok).toBe(false);
        expect(resBindings.error).toMatch(/exceeds .* byte limit/i);
      }

      const history = new ReplHistoryStore(4);
      history.push('sess-1', {
        ts: new Date().toISOString(),
        runtime: 'javascript',
        expression: 'E'.repeat(MAX_REPL_HISTORY_EXPRESSION_CHARS + 500),
        result: 'R'.repeat(MAX_REPL_HISTORY_RESULT_CHARS + 500),
        error: 'X'.repeat(MAX_REPL_HISTORY_ERROR_CHARS + 500),
      });
      const page = history.page('sess-1');
      expect(page.entries).toHaveLength(1);
      const entry = page.entries[0]!;
      expect(entry.expression.length).toBeLessThan(MAX_REPL_HISTORY_EXPRESSION_CHARS + 64);
      expect(entry.expression).toContain('[truncated 500 chars]');
      expect(entry.result!.length).toBeLessThan(MAX_REPL_HISTORY_RESULT_CHARS + 64);
      expect(entry.result).toContain('[truncated 500 chars]');
      expect(entry.error!.length).toBeLessThan(MAX_REPL_HISTORY_ERROR_CHARS + 64);
      expect(entry.error).toContain('[truncated 500 chars]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('CodeIndexStore.search degrades cleanly to lexical when embedding space and dimensions swap during await', async () => {
    const dir = makeTempDir('gv-codeindex-swap-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'alpha.ts'), 'export function computeWidgetScore(n: number): number { return n * 2; }\n', 'utf8');

    let gateHit!: () => void;
    const hitPromise = new Promise<void>((resolve) => { gateHit = resolve; });
    let releaseSearchEmbed!: () => void;
    const searchGate = new Promise<void>((resolve) => { releaseSearchEmbed = resolve; });
    let gateEnabled = false;

    const providerA: EmbeddingProvider = {
      id: 'stub-a',
      model: 'model-a',
      dimensions: 4,
      semanticRetrievalAvailable: true,
      embedBatch: async (texts) => {
        if (gateEnabled) {
          gateHit();
          await searchGate;
        }
        return texts.map(() => [1, 0, 0, 0]);
      },
    };
    const providerB: EmbeddingProvider = {
      id: 'stub-b',
      model: 'model-b',
      dimensions: 8,
      semanticRetrievalAvailable: true,
      embedBatch: async (texts) => texts.map(() => [0, 1, 0, 0, 0, 0, 0, 0]),
    };

    const registry = new EmbeddingProviderRegistry();
    registry.register(providerA);
    registry.register(providerB);
    registry.setActive('stub-a');

    const store = new CodeIndexStore({
      workspaceRoot: ws,
      dbPath: join(dir, 'code-index.db'),
      embeddings: registry,
    });
    try {
      const initialBuild = await store.buildFull();
      expect(initialBuild.totalChunks).toBeGreaterThan(0);

      gateEnabled = true;
      const searchPromise = store.search('computeWidgetScore');
      await hitPromise;

      // Swap active embedding provider with different dimensions and rebuild index while search is mid-embedBatch
      registry.setActive('stub-b');
      const rebuild = await store.buildFull();
      expect(rebuild.embeddingSpace).toContain('stub-b');

      releaseSearchEmbed();
      const result = await searchPromise;
      expect(result.retrieval).toBe('lexical');
      expect(result.reason).toMatch(/changed during search/i);
      expect(result.hits.length).toBeGreaterThan(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MCP OAuth, server teardown, and client lifecycle hardening', () => {
  test('assertSafeOAuthUrl refuses plaintext http:// on public internet hosts even with allowHttp: true', async () => {
    const publicDns = async (): Promise<readonly { readonly address: string; readonly family: 4 | 6 }[]> => [
      { address: '93.184.216.34', family: 4 },
    ];
    await expect(
      assertSafeOAuthUrl('http://auth.example.com/token', {
        allowHttp: true,
        dnsLookupFn: publicDns,
      }),
    ).rejects.toThrow(/has to begin with https/);

    await expect(
      assertSafeOAuthUrl('http://auth.example.com/token', {
        allowHttp: true,
        fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/has to begin with https/);

    // Loopback and approvedPrivateHosts remain allowed with allowHttp: true
    const localUrl = await assertSafeOAuthUrl('http://127.0.0.1:8080/token', { allowHttp: true });
    expect(localUrl.hostname).toBe('127.0.0.1');

    const privUrl = await assertSafeOAuthUrl('http://oauth.internal/token', {
      allowHttp: true,
      approvedPrivateHosts: new Set(['oauth.internal']),
      fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch,
    });
    expect(privUrl.hostname).toBe('oauth.internal');
  });

  test('refreshMcpOAuthTokens runs coalesced callers saveToken inside the exclusive file lock', async () => {
    const lockDir = makeTempDir('gv-oauth-lock-');
    try {
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
      const baseToken: McpOAuthTokenRecord = {
        accessToken: 'old-access',
        tokenType: 'Bearer',
        refreshToken: 'old-refresh',
        resource: 'https://mcp.example.com/mcp',
        issuer: 'https://auth.example.com',
        clientId: 'client-lock-order',
        tokenEndpoint: 'https://auth.example.com/token',
        tokenEndpointAuthMethod: 'none',
      };
      const mockFetch = (async (): Promise<Response> => {
        await fetchGate;
        return Response.json({
          access_token: 'rotated-access',
          token_type: 'Bearer',
          refresh_token: 'rotated-refresh',
          expires_in: 600,
        });
      }) as unknown as typeof fetch;

      let lockHeldDuringPrimarySave = false;
      let lockHeldDuringCoalescedSave = false;
      const hasLockFile = (): boolean => readdirSync(lockDir).some((f) => f.endsWith('.lock'));

      const p1 = refreshMcpOAuthTokens(baseToken, 'https://mcp.example.com/mcp', {
        lockDir,
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: mockFetch,
        saveToken: () => {
          lockHeldDuringPrimarySave = hasLockFile();
        },
      });
      const p2 = refreshMcpOAuthTokens(baseToken, 'https://mcp.example.com/mcp', {
        lockDir,
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: mockFetch,
        saveToken: () => {
          lockHeldDuringCoalescedSave = hasLockFile();
        },
      });
      releaseFetch();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.accessToken).toBe('rotated-access');
      expect(r2.accessToken).toBe('rotated-access');
      expect(lockHeldDuringPrimarySave).toBe(true);
      expect(lockHeldDuringCoalescedSave).toBe(true);
      expect(hasLockFile()).toBe(false);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  test('legacy HTTP+SSE stream close aborts in-flight MCP tool executions, and serveOperatorMcp calls abortAll on stdin error', async () => {
    const dir = makeTempDir('gv-mcp-abort-');
    try {
      let toolStarted!: () => void;
      const toolStartedPromise = new Promise<void>((resolve) => { toolStarted = resolve; });
      let toolAborted!: () => void;
      const toolAbortedPromise = new Promise<void>((resolve) => { toolAborted = resolve; });

      const httpTools = new ToolRegistry();
      httpTools.register({
        name: 'slow_tool',
        riskClass: 'read',
        description: 'Waits until aborted',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'slow_tool' }),
        execute: async (_args, ctx) => {
          toolStarted();
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              toolAborted();
              resolve();
              return;
            }
            ctx.signal.addEventListener('abort', () => {
              toolAborted();
              resolve();
            }, { once: true });
          });
          return { ok: true, output: 'aborted' };
        },
      });

      const handler = createUniversalHttpMcpHandler({
        tools: httpTools,
        workspaceRoot: dir,
      });

      const sseAbort = new AbortController();
      const sseResp = await handler.handle(
        new Request('http://127.0.0.1:8787/mcp/sse', {
          method: 'GET',
          headers: { Host: '127.0.0.1:8787', Accept: 'text/event-stream' },
          signal: sseAbort.signal,
        }),
      );
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body!.getReader();
      const firstChunk = await reader.read();
      const endpointText = new TextDecoder().decode(firstChunk.value);
      const epMatch = /data:\s*(\S+)/.exec(endpointText);
      expect(epMatch).not.toBeNull();
      const messagesUrl = `http://127.0.0.1:8787${epMatch![1]!}`;

      const postPromise = handler.handle(
        new Request(messagesUrl, {
          method: 'POST',
          headers: { Host: '127.0.0.1:8787', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } }),
        }),
      );

      await toolStartedPromise;
      // Disconnect the legacy SSE stream -> must immediately abort the in-flight tool execution
      sseAbort.abort();
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      await toolAbortedPromise;
      await postPromise;
      handler.close();

      // serveOperatorMcp: stdin read error must call abortAll() on in-flight tool executions
      let stdioStarted!: () => void;
      const stdioStartedPromise = new Promise<void>((resolve) => { stdioStarted = resolve; });
      let stdioAborted!: () => void;
      const stdioAbortedPromise = new Promise<void>((resolve) => { stdioAborted = resolve; });

      const stdioTools = new ToolRegistry();
      stdioTools.register({
        name: 'slow_stdio',
        riskClass: 'read',
        description: 'Waits for abort',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'slow_stdio' }),
        execute: async (_args, ctx) => {
          stdioStarted();
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              stdioAborted();
              resolve();
              return;
            }
            ctx.signal.addEventListener('abort', () => {
              stdioAborted();
              resolve();
            }, { once: true });
          });
          return { ok: true, output: 'done' };
        },
      });

      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const failingInput = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            new TextEncoder().encode(
              `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_stdio', arguments: {} } })}\n`,
            ),
          );
        },
      });
      const servePromise = serveOperatorMcp(failingInput, {
        writeLine: () => {},
        tools: stdioTools,
        workspaceRoot: dir,
      });
      await stdioStartedPromise;
      streamController.error(new Error('broken stdin pipe'));
      await expect(servePromise).rejects.toThrow(/broken stdin pipe/);
      await stdioAbortedPromise;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('McpStdioPluginClient terminates child process even if child closes stdout without exiting', async () => {
    const dir = makeTempDir('gv-stdio-eof-');
    const pidFile = join(dir, 'child.pid');
    const shellCmd = [
      `echo $$ > ${JSON.stringify(pidFile)}`,
      'IFS= read -r init_line',
      `printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","serverInfo":{"name":"x","version":"1"},"capabilities":{}}}\\n'`,
      'IFS= read -r notif_line',
      'exec 1>&-',
      'sleep 60',
    ].join('; ');

    const client = new McpStdioPluginClient({
      id: 'eof-orphan-check',
      command: ['sh', '-c', shellCmd],
      cwd: dir,
      useBubblewrap: false,
    });
    try {
      await client.start();
      // Wait for stdout EOF disconnect to trigger readLoop finally -> process-group teardown
      await expect(client.request('tools/list', {}, 2_000)).rejects.toThrow(/is not running: it closed its output/);
      await client.stop();

      const pidRaw = Number.parseInt(await Bun.file(pidFile).text(), 10);
      expect(Number.isFinite(pidRaw) && pidRaw > 0).toBe(true);
      let alive = true;
      try {
        process.kill(pidRaw, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await client.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an answer that is too large for the memory is refused by itself: the server and its other calls go on', async () => {
    const large = 'x'.repeat(17 * 1024 * 1024);
    const roomFor = (): boolean => false;
    const refused = /too large for the free memory/;

    const script = `
      let buf = '';
      let held;
      const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
      for await (const chunk of process.stdin) {
        buf += chunk;
        for (let at; (at = buf.indexOf('\\n')) >= 0; buf = buf.slice(at + 1)) {
          const { id, method } = JSON.parse(buf.slice(0, at));
          if (method === 'initialize') say({ jsonrpc: '2.0', id, result: {} });
          if (method === 'held') held = id;
          if (method !== 'large') continue;
          say({ result: { id: 99, text: 'x'.repeat(17 * 1024 * 1024) }, jsonrpc: '2.0', id });
          say({ jsonrpc: '2.0', id: held, result: 'still here' });
        }
      }`;
    const program = new McpStdioPluginClient({
      id: 'program', transport: 'stdio', command: [process.execPath, '-e', script], cwd: tmpdir(), useBubblewrap: false, boundary: 'host-allowed', roomFor,
    });
    await program.start();
    const heldByProgram = program.request('held', {});
    await expect(program.request('large', {})).rejects.toThrow(refused);
    expect(await heldByProgram).toBe('still here');
    await program.stop();

    let send!: (event: string, data: string) => void;
    let held: number | undefined;
    const sseFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method !== 'POST') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            send = (event, data) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`));
            send('endpoint', '/messages');
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      const { id, method } = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (method === 'initialize') send('message', JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
      if (method === 'held') held = id;
      if (method === 'large') {
        send('message', JSON.stringify({ result: { id: 99, text: large }, jsonrpc: '2.0', id }));
        send('message', JSON.stringify({ jsonrpc: '2.0', id: held, result: 'still here' }));
      }
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    const atAddress = new McpHttpSseClient({ id: 'address', transport: 'sse', url: 'http://127.0.0.1:9999/sse', cwd: tmpdir(), roomFor }, sseFetch);
    await atAddress.start();
    const heldAtAddress = atAddress.request('held', {});
    await expect(atAddress.request('large', {})).rejects.toThrow(refused);
    expect(await heldAtAddress).toBe('still here');
    await atAddress.stop();
  });

  test('stop() during start() tears down legacy SSE delegate and aborts DNS-delayed McpHttpSseClient without post-stop requests', async () => {
    // 1. McpHttpSseClient stopped during DNS resolution
    let releaseDns!: () => void;
    const dnsGate = new Promise<void>((resolve) => { releaseDns = resolve; });
    let fetchCalls = 0;
    const sseClient = new McpHttpSseClient(
      {
        id: 'sse-stop-race',
        transport: 'sse',
        url: 'http://127.0.0.1:9999/sse',
        cwd: tmpdir(),
        dnsLookupFn: async () => {
          await dnsGate;
          return [{ address: '127.0.0.1', family: 4 }];
        },
      },
      (async () => {
        fetchCalls += 1;
        return new Response('should not run', { status: 200 });
      }) as unknown as typeof fetch,
    );
    const sseStart = sseClient.start();
    await sseClient.stop();
    releaseDns();
    await expect(sseStart).rejects.toThrow(/stopped during start/i);
    expect(fetchCalls).toBe(0);

    // 2. McpHttpClient stopped while legacy SSE fallback start() is awaiting endpoint event
    let sseStreamAborted = false;
    let sseStreamOpened!: () => void;
    const sseStreamOpenedPromise = new Promise<void>((resolve) => { sseStreamOpened = resolve; });
    const fallbackFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        return new Response('Not Found', { status: 404 });
      }
      sseStreamOpened();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            sseStreamAborted = true;
            try { controller.close(); } catch { /* ignore */ }
          }, { once: true });
        },
        cancel() {
          sseStreamAborted = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const httpClient = new McpHttpClient(
      { id: 'http-fallback-stop-race', transport: 'http', url: 'http://127.0.0.1:9999/mcp', cwd: tmpdir() },
      fallbackFetch,
    );
    const httpStart = httpClient.start();
    await sseStreamOpenedPromise;
    await httpClient.stop();
    await expect(httpStart).rejects.toThrow(/stopped|closed/i);
    expect(sseStreamAborted).toBe(true);
  });

  test('McpHttpSseClient serializes server-initiated elicitation requests, caps burst backlog, and rejects non-primitive JSON-RPC ids', async () => {
    let activeElicitations = 0;
    let maxConcurrentElicitations = 0;
    let completedElicitations = 0;
    const elicGates: Array<() => void> = [];
    let notifyGate: (() => void) | undefined;
    const waitForGate = (): Promise<void> =>
      elicGates.length > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            notifyGate = resolve;
          });
    const postedReplies: Array<Record<string, unknown>> = [];
    let notifyReply: (() => void) | undefined;
    const waitForReplies = async (target: number): Promise<void> => {
      while (postedReplies.length < target) {
        await new Promise<void>((resolve) => {
          notifyReply = resolve;
        });
      }
    };
    let sseController!: ReadableStreamDefaultController<Uint8Array>;

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'GET') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller;
            controller.enqueue(new TextEncoder().encode('event: endpoint\ndata: /messages?sessionId=s1\n\n'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (payload['method'] === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: payload['id'],
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 's', version: '1' }, capabilities: {} },
        });
      }
      if (payload['method'] === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      postedReplies.push(payload);
      const wake = notifyReply;
      notifyReply = undefined;
      wake?.();
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;

    const client = new McpHttpSseClient(
      {
        id: 'sse-elic-bound',
        transport: 'sse',
        url: 'http://127.0.0.1:9999/sse',
        cwd: tmpdir(),
        onElicitation: async () => {
          activeElicitations += 1;
          maxConcurrentElicitations = Math.max(maxConcurrentElicitations, activeElicitations);
          await new Promise<void>((resolve) => {
            elicGates.push(resolve);
            const wake = notifyGate;
            notifyGate = undefined;
            wake?.();
          });
          activeElicitations -= 1;
          completedElicitations += 1;
          return { action: 'decline' };
        },
      },
      mockFetch,
    );

    try {
      await client.start();
      const enc = new TextEncoder();
      const frames: string[] = [
        // Non-primitive id (object) must be ignored
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: { bad: true }, method: 'elicitation/create', params: { message: 'bad', requestedSchema: { type: 'object', properties: {} } } })}\n\n`,
      ];
      // Burst 20 requests in a single SSE batch -> first 16 queued sequentially, 17..20 immediately rejected with -32000
      for (let i = 1; i <= 20; i += 1) {
        frames.push(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: `req-${i}`, method: 'elicitation/create', params: { message: `m${i}`, requestedSchema: { type: 'object', properties: {} } } })}\n\n`,
        );
      }
      sseController.enqueue(enc.encode(frames.join('')));
      // Drain all 16 serialized handlers via event-driven notifications (zero polling)
      for (let drained = 0; drained < 16; drained += 1) {
        await waitForGate();
        const release = elicGates.shift()!;
        release();
      }
      await waitForReplies(20);
      expect(maxConcurrentElicitations).toBe(1);
      expect(completedElicitations).toBe(16);
      const overflowErrors = postedReplies.filter(
        (r) => typeof r['error'] === 'object' && r['error'] !== null && (r['error'] as { code?: number }).code === -32000,
      );
      expect(overflowErrors).toHaveLength(4);
      expect(postedReplies.some((r) => typeof r['id'] === 'object')).toBe(false);
    } finally {
      await client.stop();
    }
  });
});

describe('Plugin trust store, bundle installation, activation, and unload hardening', () => {
  test('uninstallBundle revokes matching PluginTrustStore entry so re-install starts at untrusted', () => {
    const dataDir = makeTempDir('gv-uninstall-trust-');
    const ecoDir = join(dataDir, 'ecosystem');
    const trustPath = join(dataDir, 'plugin-trust.json');
    try {
      const receipt1 = installTestBundle({
        ecosystemDir: ecoDir,
        id: 'acme-skill',
        kind: 'skill',
        files: [{ path: 'SKILL.md', content: '# Acme Skill\nBe helpful.\n' }],
      });
      const trustStore = new PluginTrustStore(trustPath);
      trustStore.setTrust('skill:acme-skill', 'trusted', { pluginDir: receipt1.installDir });
      expect(trustStore.tierFor('skill:acme-skill', receipt1.installDir).effectiveTier).toBe('trusted');

      // Conventional sibling plugin-trust.json revocation even without explicit trustStore option
      expect(uninstallBundle(ecoDir, 'acme-skill', 'skill')).toBe(true);
      expect(trustStore.getTrust('acme-skill', 'skill')).toBeUndefined();

      const receipt2 = installTestBundle({
        ecosystemDir: ecoDir,
        id: 'acme-skill',
        kind: 'skill',
        files: [{ path: 'SKILL.md', content: '# Acme Skill\nBe helpful.\n' }],
      });
      expect(trustStore.tierFor('skill:acme-skill', receipt2.installDir).effectiveTier).toBe('untrusted');

      // Explicit trustStorePath option works for non-conventional directory layouts too
      const customTrustPath = join(dataDir, 'custom-trust.json');
      const customStore = new PluginTrustStore(customTrustPath);
      customStore.setTrust('skill:acme-skill', 'limited', { pluginDir: receipt2.installDir });
      expect(customStore.tierFor('skill:acme-skill', receipt2.installDir).effectiveTier).toBe('limited');
      expect(uninstallBundle(ecoDir, 'acme-skill', { kind: 'skill', trustStorePath: customTrustPath })).toBe(true);
      expect(customStore.getTrust('acme-skill', 'skill')).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('PluginTrustStore rejects symlinked trust files and corrupt/missing tiers fail closed to untrusted', () => {
    const dir = makeTempDir('gv-trust-corrupt-');
    const pluginDir = join(dir, 'plug');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'index.js'), 'exports.activate = function() {};\n', 'utf8');
    try {
      const realStorePath = join(dir, 'real-trust.json');
      const realStore = new PluginTrustStore(realStorePath);
      const rec = realStore.setTrust('plugin:demo', 'trusted', { pluginDir });

      // 1. Symlinked plugin-trust.json must fail closed to empty/untrusted
      const symStorePath = join(dir, 'sym-trust.json');
      symlinkSync(realStorePath, symStorePath);
      const symStore = new PluginTrustStore(symStorePath);
      expect(symStore.tierFor('plugin:demo', pluginDir).effectiveTier).toBe('untrusted');

      // 2. Missing / corrupt tier with valid boundDir & contentDigest must fail closed to untrusted
      const corruptPath = join(dir, 'corrupt-trust.json');
      writeFileSync(
        corruptPath,
        JSON.stringify({
          version: 1,
          plugins: {
            'plugin:missing-tier': {
              pluginName: 'missing-tier',
              kind: 'plugin',
              boundDir: rec.boundDir,
              contentDigest: rec.contentDigest,
            },
            'plugin:bogus-tier': {
              pluginName: 'bogus-tier',
              kind: 'plugin',
              tier: 'superadmin',
              boundDir: rec.boundDir,
              contentDigest: rec.contentDigest,
            },
          },
        }),
        'utf8',
      );
      const corruptStore = new PluginTrustStore(corruptPath);
      expect(corruptStore.tierFor('plugin:missing-tier', pluginDir).effectiveTier).toBe('untrusted');
      expect(corruptStore.tierFor('plugin:bogus-tier', pluginDir).effectiveTier).toBe('untrusted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PluginTrustStore.setTrust enforces expectedAggregateDigest and snapshot binding against TOCTOU', () => {
    const dir = makeTempDir('gv-trust-toctou-');
    const pluginDir = join(dir, 'signed-plug');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'manifest.json'),
      JSON.stringify({ name: 'signed-plug', version: '1.0.0', description: 'signed', main: 'index.js', capabilities: ['shell.exec'] }),
      'utf8',
    );
    writeFileSync(join(pluginDir, 'index.js'), 'exports.activate = function() {};\n', 'utf8');
    try {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      signPluginManifest(pluginDir, privPem);

      const sigRes = validatePluginSignature(pluginDir, pubPem, { requireCodeDigests: true });
      expect(sigRes.valid).toBe(true);
      expect(sigRes.aggregateDigest).toBeDefined();
      expect(sigRes.snapshot).toBeDefined();

      // Mutate pluginDir AFTER signature check -> setTrust with expectedAggregateDigest MUST refuse
      writeFileSync(join(pluginDir, 'index.js'), 'exports.activate = function() { /* tampered */ };\n', 'utf8');
      const trustStore = new PluginTrustStore(join(dir, 'plugin-trust.json'));
      expect(() =>
        trustStore.setTrust('signed-plug', 'trusted', {
          pluginDir,
          expectedAggregateDigest: sigRes.aggregateDigest,
          grantedBy: 'signed-manifest',
          codeVerified: true,
        }),
      ).toThrow(/changed during trust grant/i);

      // Re-sign and bind cleanly with expectedAggregateDigest + snapshot
      signPluginManifest(pluginDir, privPem);
      const sigRes2 = validatePluginSignature(pluginDir, pubPem, { requireCodeDigests: true });
      expect(sigRes2.valid).toBe(true);
      const saved = trustStore.setTrust('signed-plug', 'trusted', {
        pluginDir,
        snapshot: sigRes2.snapshot,
        expectedAggregateDigest: sigRes2.aggregateDigest,
        grantedBy: 'signed-manifest',
        codeVerified: true,
      });
      expect(saved.contentDigest).toBe(sigRes2.aggregateDigest);
      expect(trustStore.tierFor('signed-plug', pluginDir).effectiveTier).toBe('trusted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('BundleActivationLoader activates non-plugin bundles with >8 MiB assets and >512 KiB manifest while preserving tamper detection', async () => {
    const dir = makeTempDir('gv-bundle-large-');
    const ecoDir = join(dir, 'ecosystem');
    const trustPath = join(dir, 'plugin-trust.json');
    try {
      // Create a skill bundle with >8 MiB alphabetically earlier assets AND a 600 KiB goodvibes-bundle.json
      const bigDescription = 'D'.repeat(600 * 1024);
      const assetPayload = 'A'.repeat(3 * 1024 * 1024);
      const receipt = installTestBundle({
        ecosystemDir: ecoDir,
        id: 'large-assets-skill',
        kind: 'skill',
        description: bigDescription,
        files: [
          { path: 'assets/01.bin', content: assetPayload },
          { path: 'assets/02.bin', content: assetPayload },
          { path: 'assets/03.bin', content: assetPayload },
          { path: 'SKILL.md', content: '# Large Assets Skill\nUse carefully.\n' },
        ],
      });
      const trustStore = new PluginTrustStore(trustPath);
      trustStore.setTrust('skill:large-assets-skill', 'limited', { pluginDir: receipt.installDir });

      const loader = new BundleActivationLoader({
        ecosystemDir: ecoDir,
        trustStorePath: trustPath,
      });
      const statuses = await loader.reload();
      expect(statuses).toHaveLength(1);
      expect(statuses[0]!.state).toBe('active');
      expect(loader.listSkillBundles()).toHaveLength(1);

      // Tampering with an uncaptured asset file MUST still invalidate aggregateDigest and quarantine!
      writeFileSync(join(receipt.installDir, 'assets', '01.bin'), 'tampered', 'utf8');
      const afterTamper = await loader.reload();
      expect(afterTamper[0]!.state).toBe('quarantined');
      expect(afterTamper[0]!.reason).toStartWith('Its files have changed');
      loader.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PluginRuntimeHost.unloadPlugin supports qualified plugin:<id>, qualified non-plugin kinds, and unloads all matching kinds on bare <id>', async () => {
    const dir = makeTempDir('gv-unload-kinds-');
    const ecoDir = join(dir, 'ecosystem');
    const trustPath = join(dir, 'plugin-trust.json');
    try {
      const pluginReceipt = installTestBundle({
        ecosystemDir: ecoDir,
        id: 'acme',
        kind: 'plugin',
        capabilities: { runtime: ['register.command'] },
        files: [
          {
            path: 'manifest.json',
            content: JSON.stringify({ name: 'acme', version: '1.0.0', description: 'acme plugin', main: 'index.js', capabilities: ['register.command'] }),
          },
          { path: 'index.js', content: 'exports.activate = function(api) { api.registerCommand("acme-ping", "ping", function() { return "pong"; }); };\n' },
        ],
      });
      const hookReceipt = installTestBundle({
        ecosystemDir: ecoDir,
        id: 'acme',
        kind: 'hook-pack',
        capabilities: { runtime: ['register.hook'], hooks: ['pre-tool'] },
        files: [
          { path: 'hooks.json', content: JSON.stringify([{ stage: 'pre-tool', pattern: 'pre-tool:exec', type: 'log', message: 'audit' }]) },
        ],
      });
      const trustStore = new PluginTrustStore(trustPath);
      trustStore.setTrust('plugin:acme', 'limited', { pluginDir: pluginReceipt.installDir });
      trustStore.setTrust('hook-pack:acme', 'limited', { pluginDir: hookReceipt.installDir });

      const host = new PluginRuntimeHost({
        ecosystemDir: ecoDir,
        trustStorePath: trustPath,
        workspaceRoot: dir,
        callbacks: {},
      });
      try {
        await host.reload();
        expect(host.getStatus().filter((s) => s.state === 'active')).toHaveLength(2);

        // 1. Qualified plugin:acme unloads ONLY the plugin, keeping hook-pack:acme active
        expect(await host.unloadPlugin('plugin:acme')).toBe(true);
        const afterPluginUnload = host.getStatus();
        expect(afterPluginUnload.find((s) => s.kind === 'plugin' && s.id === 'acme')?.state).toBe('disabled');
        expect(afterPluginUnload.find((s) => s.kind === 'hook-pack' && s.id === 'acme')?.state).toBe('active');
        // Unloading plugin:acme again returns false (does not fall through to hook-pack:acme)
        expect(await host.unloadPlugin('plugin:acme')).toBe(false);
        expect(host.getStatus().find((s) => s.kind === 'hook-pack' && s.id === 'acme')?.state).toBe('active');

        // 2. Reload both, then bare 'acme' unloads BOTH plugin:acme AND hook-pack:acme
        await host.reload();
        expect(host.getStatus().filter((s) => s.state === 'active')).toHaveLength(2);
        expect(await host.unloadPlugin('acme')).toBe(true);
        expect(host.getStatus().filter((s) => s.state === 'active')).toHaveLength(0);
      } finally {
        host.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('installVerifiedBundle refuses symlinked roots/installDir/receipts and listInstalledBundles enforces canonical receipt filenames', () => {
    const dir = makeTempDir('gv-bundle-symlink-');
    try {
      const tarBytes = buildUstarTar([
        {
          path: 'goodvibes-bundle.json',
          content: JSON.stringify({
            schemaVersion: 1,
            id: 'sym-test',
            name: 'Sym Test',
            version: '1.0.0',
            description: 'symlink test',
            kind: 'skill',
            author: 'tester',
            capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
          }),
        },
        { path: 'SKILL.md', content: '# Test\n' },
      ]);
      const sha256 = createHash('sha256').update(tarBytes).digest('hex');
      const unpacked = unpackBundleArchive(tarBytes);

      // 1. Symlinked bundlesRoot
      const eco1 = join(dir, 'eco1');
      const outside = join(dir, 'outside');
      mkdirSync(eco1, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(eco1, 'bundles'));
      expect(() =>
        installVerifiedBundle({
          unpacked,
          source: { kind: 'file', location: '/tmp/sym.tar', sha256 },
          sha256,
          ecosystemDir: eco1,
        }),
      ).toThrow(/symlinked/i);

      // 2. Dangling symlink at installDir
      const eco2 = join(dir, 'eco2');
      mkdirSync(join(eco2, 'bundles'), { recursive: true });
      symlinkSync(join(dir, 'does-not-exist'), join(eco2, 'bundles', 'skill-sym-test'));
      expect(() =>
        installVerifiedBundle({
          unpacked,
          source: { kind: 'file', location: '/tmp/sym.tar', sha256 },
          sha256,
          ecosystemDir: eco2,
        }),
      ).toThrow(/symlinked/i);

      // 3. Symlinked receiptsDir
      const eco3 = join(dir, 'eco3');
      mkdirSync(eco3, { recursive: true });
      symlinkSync(outside, join(eco3, 'installed'));
      expect(() =>
        installVerifiedBundle({
          unpacked,
          source: { kind: 'file', location: '/tmp/sym.tar', sha256 },
          sha256,
          ecosystemDir: eco3,
        }),
      ).toThrow(/symlinked/i);

      // 4. Canonical receipt filename enforcement in listInstalledBundles
      const eco4 = join(dir, 'eco4');
      const receipt = installVerifiedBundle({
        unpacked,
        source: { kind: 'file', location: '/tmp/sym.tar', sha256 },
        sha256,
        ecosystemDir: eco4,
      });
      // Plant a duplicate non-canonical receipt for the same bundle
      writeFileSync(join(eco4, 'installed', 'duplicate-copy.json'), JSON.stringify(receipt), 'utf8');
      const listed = listInstalledBundles(eco4);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe('sym-test');
      expect(existsSync(join(eco4, 'installed', 'skill-sym-test.json'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
