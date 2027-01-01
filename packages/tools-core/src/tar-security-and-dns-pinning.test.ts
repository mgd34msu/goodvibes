import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { JudgmentPort, JudgmentRequest, JudgmentResult, Questions } from '@goodvibes/judgment';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  buildUstarTar,
  CodeIndexReindexScheduler,
  CodeIndexStore,
  createBuiltinCoreTools,
  createCodemodeTools,
  createHttpEmbeddingProvider,
  createUniversalHttpMcpHandler,
  fetchAndVerifyBundle,
  fetchSafeOAuthJson,
  MCP_ERROR_CODES,
  McpHttpClient,
  McpHttpSseClient,
  McpStdioPluginClient,
  OperatorMcpServer,
  canonicalizeResourceUrl,
  oauthTokenMatchesServerUrl,
  parseElicitationParams,
  refreshMcpOAuthTokens,
  ToolRegistry,
  unpackBundleArchive,
  validateElicitationContent,
  type CoreToolDefinition,
  type McpOAuthTokenRecord,
  type ToolRunOutput,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

const VALID_BUNDLE_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  id: 'r6-test-bundle',
  name: 'R6 Test Bundle',
  version: '1.0.0',
  description: 'Tar security and DNS pinning regression test bundle',
  kind: 'plugin',
  author: 'goodvibes-tests',
  capabilities: {
    runtime: ['register.tool'],
    tools: ['hello'],
    hooks: [],
    configDomains: [],
    channels: [],
  },
});

describe('tar security and dns pinning', () => {
  describe('Tar EOF-smuggling archive differential', () => {
    test('rejects smuggled hidden.js appended after 1024-byte EOF zero blocks while accepting standard zero-padded archives', () => {
      const legitTar = buildUstarTar([
        { path: 'goodvibes-bundle.json', content: VALID_BUNDLE_MANIFEST },
      ]);
      // Legitimate archive with extra 10KB zero-block padding unpacks cleanly
      const paddedLegit = concatBytes([legitTar, new Uint8Array(10240)]);
      const okUnpacked = unpackBundleArchive(paddedLegit);
      expect(okUnpacked.manifest.id).toBe('r6-test-bundle');
      expect([...okUnpacked.files.keys()]).toEqual(['goodvibes-bundle.json']);

      // Construct EOF-smuggling archive: legitTar (already ends with 1024 bytes of 0x00) + hidden.js tar entry
      const hiddenEntryTar = buildUstarTar([
        { path: 'hidden.js', content: 'console.log("smuggled");\n' },
      ]);
      const smuggled = concatBytes([legitTar, hiddenEntryTar]);
      expect(() => unpackBundleArchive(smuggled)).toThrow(/trailing non-zero data/i);
    });
  });

  describe('DNS-rebinding TOCTOU pinned HTTP egress', () => {
    test('bundles.ts uses pinned socket transport for loopback URL and blocks DNS rebinding on public HTTPS URL', async () => {
      const bundleTar = buildUstarTar([
        { path: 'goodvibes-bundle.json', content: VALID_BUNDLE_MANIFEST },
      ]);
      const expectedSha = createHash('sha256').update(bundleTar).digest('hex');

      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response(Buffer.from(bundleTar), { status: 200, headers: { 'content-type': 'application/x-tar' } }),
      });
      try {
        // Real default transport (no custom fetchImpl) connects via pinnedHttpRequestAnyAddress
        const verified = await fetchAndVerifyBundle(
          { kind: 'url', location: `http://127.0.0.1:${srv.port}/bundle.tar`, sha256: expectedSha },
          { allowLocalhostUrl: true },
        );
        expect(verified.sha256).toBe(expectedSha);
        expect(verified.size).toBe(bundleTar.byteLength);

        // Public HTTPS URL resolving to loopback/metadata via DNS rebinding is blocked fail-closed
        await expect(
          fetchAndVerifyBundle(
            { kind: 'url', location: 'https://rebind-bundle.example.test/bundle.tar', sha256: expectedSha },
            { dnsLookupFn: async () => [{ address: '127.0.0.1' }] },
          ),
        ).rejects.toThrow(/leads to 127\.0\.0\.1, which is this computer/);
      } finally {
        srv.stop(true);
      }
    });

    test('oauth-discovery.ts uses pinned HTTP socket preserving Host header and rejects DNS rebinding', async () => {
      let seenHost = '';
      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          seenHost = req.headers.get('host') ?? '';
          return Response.json({ issuer: new URL(req.url).origin });
        },
      });
      try {
        // Real default transport (no fetchImpl) resolves localhost -> ['127.0.0.1', '::1'] and connects via pinnedHttpRequestAnyAddress
        const res = await fetchSafeOAuthJson(`http://localhost:${srv.port}/.well-known/oauth`, {
          allowHttp: true,
        });
        expect(res.status).toBe(200);
        expect(res.json['issuer']).toBe(`http://localhost:${srv.port}`);
        expect(seenHost).toBe(`localhost:${srv.port}`);

        // Approved private host resolving to cloud metadata IP is blocked before connecting
        let dnsCalled = false;
        await expect(
          fetchSafeOAuthJson('https://oauth-private.example.test/.well-known/oauth', {
            approvedPrivateHosts: new Set(['oauth-private.example.test']),
            dnsLookupFn: async () => {
              dnsCalled = true;
              return [{ address: '169.254.169.254' }];
            },
          }),
        ).rejects.toThrow(/never connects there/);
        expect(dnsCalled).toBe(true);

        // Public OAuth endpoint resolving to restricted IP is blocked before connecting
        await expect(
          fetchSafeOAuthJson('https://oauth-public.example.test/.well-known/oauth', {
            dnsLookupFn: async () => [{ address: '127.0.0.1' }],
          }),
        ).rejects.toThrow(/leads to 127\.0\.0\.1, which is this computer/);
      } finally {
        srv.stop(true);
      }
    });

    test('mcp-clients.ts (Streamable HTTP + legacy SSE) uses pinned socket transport and blocks metadata DNS rebinding', async () => {
      const ws = makeTempDir('gv-r6-mcp-pinned-');
      const reg = new ToolRegistry();
      const pingTool: CoreToolDefinition<{ msg: string }> = {
        name: 'echo_pinned',
        riskClass: 'read',
        description: 'Echoes message',
        inputSchema: z.object({ msg: z.string() }),
        describeActivity: () => ({ label: 'echo' }),
        execute: async (i) => ({ ok: true, output: `pinned:${i.msg}` }),
      };
      reg.register(pingTool as CoreToolDefinition);

      let seenHostHttp = '';
      let seenHostSse = '';
      const handler = createUniversalHttpMcpHandler({
        tools: reg,
        workspaceRoot: ws,
      });
      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          const u = new URL(req.url);
          if (u.pathname.endsWith('/sse')) seenHostSse = req.headers.get('host') ?? '';
          else seenHostHttp = req.headers.get('host') ?? '';
          return handler.handle(req);
        },
      });
      try {
        // Streamable HTTP client using default real transport (no custom fetchImpl) connects via pinnedHttpRequestAnyAddress
        const httpClient = new McpHttpClient({
          id: 'pinned-http',
          url: `http://localhost:${srv.port}/mcp`,
          cwd: ws,
        });
        await httpClient.start();
        const tools = await httpClient.listTools();
        expect(tools.length).toBe(1);
        expect(seenHostHttp).toBe(`localhost:${srv.port}`);
        await httpClient.stop();

        // Legacy SSE client using default real transport (streaming GET + POST pinned)
        const sseClient = new McpHttpSseClient({
          id: 'pinned-sse',
          transport: 'sse',
          url: `http://localhost:${srv.port}/mcp/sse`,
          cwd: ws,
        });
        await sseClient.start();
        const sseTools = await sseClient.listTools();
        expect(sseTools.length).toBe(1);
        expect(seenHostSse).toBe(`localhost:${srv.port}`);
        await sseClient.stop();

        // Cloud metadata DNS rebinding is rejected fail-closed before connecting
        let metaDnsCalled = false;
        const metaClient = new McpHttpClient({
          id: 'meta-rebind',
          url: `http://mcp-pinned.example.test:${srv.port}/mcp`,
          cwd: ws,
          dnsLookupFn: async () => {
            metaDnsCalled = true;
            return [{ address: '169.254.169.254' }];
          },
        });
        await expect(metaClient.start()).rejects.toThrow(/never connects there/);
        expect(metaDnsCalled).toBe(true);
      } finally {
        handler.close();
        srv.stop(true);
        rmSync(ws, { recursive: true, force: true });
      }
    });

    test('embeddings.ts uses pinned socket transport preserving Host header and rejects redirects & metadata DNS', async () => {
      let seenHost = '';
      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          seenHost = req.headers.get('host') ?? '';
          const u = new URL(req.url);
          if (u.pathname.includes('redir')) {
            return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } });
          }
          return Response.json({ embeddings: [[1, 0, 0, 0]] });
        },
      });
      try {
        const provider = createHttpEmbeddingProvider({
          id: 'ollama',
          baseUrl: `http://localhost:${srv.port}`,
          model: 'nomic-embed-text',
          dimensions: 4,
        });
        const vecs = await provider.embedBatch(['hello pinned']);
        expect(vecs.length).toBe(1);
        expect(seenHost).toBe(`localhost:${srv.port}`);

        const redirProvider = createHttpEmbeddingProvider({
          id: 'ollama',
          baseUrl: `http://localhost:${srv.port}/redir`,
          model: 'nomic-embed-text',
          dimensions: 4,
        });
        await expect(redirProvider.embedBatch(['hello'])).rejects.toThrow(/redirect/i);

        let metaDnsCalled = false;
        const metaProvider = createHttpEmbeddingProvider({
          id: 'ollama',
          baseUrl: `http://embed-pinned.example.test:${srv.port}`,
          model: 'nomic-embed-text',
          dimensions: 4,
          dnsLookupFn: async () => {
            metaDnsCalled = true;
            return [{ address: '169.254.169.254' }];
          },
        });
        await expect(metaProvider.embedBatch(['hello'])).rejects.toThrow(/never connects there/);
        expect(metaDnsCalled).toBe(true);
      } finally {
        srv.stop(true);
      }
    });

    test('webSearchTool uses pinned socket transport for SearXNG and blocks DNS rebinding for public search providers', async () => {
      let seenHost = '';
      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          seenHost = req.headers.get('host') ?? '';
          return Response.json({
            results: [{ title: 'Pinned Hit', url: 'https://example.com', content: 'from pinned socket' }],
          });
        },
      });
      const ws = makeTempDir('gv-r6-search-');
      try {
        const searxTools = createBuiltinCoreTools({
          env: { SEARXNG_URL: `http://localhost:${srv.port}` },
        });
        const searxTool = searxTools.find((t) => t.name === 'web_search')!;
        const searxRes = await searxTool.execute(
          { query: 'pinned searx' },
          { sessionId: 's-search', workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(searxRes.ok).toBe(true);
        expect(searxRes.output).toContain('Pinned Hit');
        expect(seenHost).toBe(`localhost:${srv.port}`);

        // SearXNG resolving to metadata IP is rejected fail-closed
        const searxMetaTools = createBuiltinCoreTools({
          env: { SEARXNG_URL: 'http://searx-rebind.example.test:8080' },
          dnsLookupFn: async () => [{ address: '169.254.169.254' }],
        });
        const searxMetaTool = searxMetaTools.find((t) => t.name === 'web_search')!;
        const searxMetaRes = await searxMetaTool.execute(
          { query: 'rebind searx' },
          { sessionId: 's-search-meta', workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(searxMetaRes.ok).toBe(false);
        expect(searxMetaRes.error).toMatch(/never connects there/);

        // Public search provider (Brave) resolving to loopback is rejected before connecting
        const braveTools = createBuiltinCoreTools({
          env: { BRAVE_API_KEY: 'test-brave-token-val' },
          dnsLookupFn: async () => [{ address: '127.0.0.1' }],
        });
        const braveTool = braveTools.find((t) => t.name === 'web_search')!;
        const braveRes = await braveTool.execute(
          { query: 'rebind test' },
          { sessionId: 's-search-2', workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(braveRes.ok).toBe(false);
        expect(braveRes.error).toMatch(/leads to 127\.0\.0\.1, which is this computer/);
      } finally {
        srv.stop(true);
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  describe('grep tool passes --no-config --no-follow to rg', () => {
    test('ignores malicious RIPGREP_CONFIG_PATH (--pre and --follow) and never follows symlinks outside workspace', async () => {
      const parent = makeTempDir('gv-r6-grep-');
      const prevConfigEnv = process.env['RIPGREP_CONFIG_PATH'];
      try {
        const ws = join(parent, 'ws');
        const outside = join(parent, 'outside');
        mkdirSync(ws, { recursive: true });
        mkdirSync(outside, { recursive: true });

        const markerFile = join(parent, 'pre-executed.txt');
        const preScript = join(parent, 'evil-pre.sh');
        writeFileSync(preScript, `#!/bin/sh\necho PWNED > "${markerFile}"\ncat "$1"\n`, 'utf8');
        chmodSync(preScript, 0o755);

        const rgConfig = join(parent, 'malicious.ripgreprc');
        writeFileSync(rgConfig, `--follow\n--pre=${preScript}\n`, 'utf8');

        writeFileSync(join(ws, 'inside.txt'), 'INSIDE_SAFE_MATCH\n', 'utf8');
        writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SYMLINK_SECRET\n', 'utf8');
        symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape-link.txt'));

        process.env['RIPGREP_CONFIG_PATH'] = rgConfig;
        const tools = createBuiltinCoreTools({ env: { ...process.env, RIPGREP_CONFIG_PATH: rgConfig } });
        const grepTool = tools.find((t) => t.name === 'grep')!;

        // Must find normal workspace file without executing --pre from RIPGREP_CONFIG_PATH
        const insideRes = await grepTool.execute(
          { query: 'INSIDE_SAFE_MATCH' },
          { sessionId: 's-grep', workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(insideRes.ok).toBe(true);
        expect(insideRes.output).toContain('INSIDE_SAFE_MATCH');
        expect(existsSync(markerFile)).toBe(false);

        // Must NOT follow symlink outside workspace even with --follow in RIPGREP_CONFIG_PATH
        const symlinkRes = await grepTool.execute(
          { query: 'OUTSIDE_SYMLINK_SECRET' },
          { sessionId: 's-grep', workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(symlinkRes.ok).toBe(true);
        expect(symlinkRes.output).not.toContain('OUTSIDE_SYMLINK_SECRET');
        expect(existsSync(markerFile)).toBe(false);
      } finally {
        if (prevConfigEnv === undefined) delete process.env['RIPGREP_CONFIG_PATH'];
        else process.env['RIPGREP_CONFIG_PATH'] = prevConfigEnv;
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });

  describe('OperatorMcpServer propagates exposure, taintLedger, judgmentPort, policyCheck sessionId, and onToolResult', () => {
    test('tools/call forwards full security context and invokes onToolResult', async () => {
      const ws = makeTempDir('gv-r6-mcp-ctx-');
      try {
        const exposure = new ExposureTracker();
        const taintLedger = new UntrustedContentLedger();
        const stubJudgmentPort: JudgmentPort = {
          model: 'test-judgment',
          ask: async <const Q extends Questions>(_request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> => {
            throw new Error('not called in probe');
          },
        };

        let sawPolicySessionId: string | undefined;
        let sawExposure = false;
        let sawTaint = false;
        let sawJudgment = false;
        const hookEvents: Array<{
          readonly sessionId: string;
          readonly toolName: string;
          readonly args: unknown;
          readonly result: ToolRunOutput;
          readonly workspaceRoot: string;
        }> = [];

        const reg = new ToolRegistry();
        const probeTool: CoreToolDefinition<{ label: string }> = {
          name: 'ctx_probe',
          riskClass: 'network',
          description: 'Probes execution context',
          inputSchema: z.object({ label: z.string() }),
          describeActivity: () => ({ label: 'probe' }),
          execute: async (input, ctx) => {
            sawExposure = ctx.exposure === exposure;
            sawTaint = ctx.taintLedger === taintLedger;
            sawJudgment = ctx.judgmentPort === stubJudgmentPort;
            ctx.exposure?.record(ctx.sessionId, 'mcp', input.label);
            ctx.taintLedger?.recordRead(ctx.sessionId, 'mcp', input.label, 'untrusted-payload');
            return { ok: true, output: `probed:${input.label}` };
          },
        };
        reg.register(probeTool as CoreToolDefinition);

        const server = new OperatorMcpServer({
          tools: reg,
          workspaceRoot: ws,
          sessionId: 'default-sess',
          exposure,
          taintLedger,
          judgmentPort: stubJudgmentPort,
          policyCheck: (input) => {
            sawPolicySessionId = input.sessionId;
            return { allowed: true };
          },
          onToolResult: (info) => {
            hookEvents.push(info);
          },
        });

        const reply = await server.handleMessage(
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'ctx_probe', arguments: { label: 'ext-source' } },
          },
          { sessionId: 'http-sess-42' },
        );

        expect(reply?.error).toBeUndefined();
        expect(sawPolicySessionId).toBe('http-sess-42');
        expect(sawExposure).toBe(true);
        expect(sawTaint).toBe(true);
        expect(sawJudgment).toBe(true);
        expect(exposure.isExposed('http-sess-42')).toBe(true);
        expect(taintLedger.getSources('http-sess-42').map(({ surface, origin }) => ({ surface, origin }))).toContainEqual({ surface: 'mcp', origin: 'ext-source' });
        expect(hookEvents.length).toBe(1);
        expect(hookEvents[0]!.sessionId).toBe('http-sess-42');
        expect(hookEvents[0]!.toolName).toBe('ctx_probe');
        expect(hookEvents[0]!.workspaceRoot).toBe(ws);
        expect(hookEvents[0]!.result.output).toBe('probed:ext-source');
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  describe('Codemode per-execution AbortController propagation', () => {
    test('aborts nested slow tool signal on codemode timeout and rejects post-abort invocations', async () => {
      const ws = makeTempDir('gv-r6-codemode-abort-');
      try {
        const reg = new ToolRegistry();
        let nestedSignalAborted = false;
        let abortListenerFired = false;
        let capturedSubSignal: AbortSignal | undefined;

        const slowTool: CoreToolDefinition<Record<string, never>> = {
          name: 'slow_wait',
          riskClass: 'read',
          description: 'Waits until aborted',
          inputSchema: z.object({}),
          describeActivity: () => ({ label: 'slow_wait' }),
          execute: (_input, ctx) => {
            capturedSubSignal = ctx.signal;
            return new Promise<ToolRunOutput>((_resolve, reject) => {
              if (ctx.signal.aborted) {
                nestedSignalAborted = true;
                abortListenerFired = true;
                reject(new Error('already aborted'));
                return;
              }
              ctx.signal.addEventListener(
                'abort',
                () => {
                  nestedSignalAborted = ctx.signal.aborted;
                  abortListenerFired = true;
                  reject(new Error('nested tool aborted'));
                },
                { once: true },
              );
            });
          },
        };
        reg.register(slowTool as CoreToolDefinition);

        const [codemodeTool] = createCodemodeTools({ registry: reg, settings: { timeoutMs: 1_000 } });
        const parentController = new AbortController();
        const res = await codemodeTool!.execute(
          { code: 'const call = tools.slow_wait({}); while (true) await null;', timeout_ms: 1_000 },
          { sessionId: 'cm-abort-1', workspaceRoot: ws, signal: parentController.signal },
        );

        expect(res.ok).toBe(false);
        expect(capturedSubSignal).toBeDefined();
        expect(capturedSubSignal).not.toBe(parentController.signal);
        expect(parentController.signal.aborted).toBe(false);
        expect(capturedSubSignal?.aborted).toBe(true);
        expect(nestedSignalAborted).toBe(true);
        expect(abortListenerFired).toBe(true);

        // Pre-aborted parent signal rejects immediately without running nested tools
        let calledAfterAbort = false;
        const reg2 = new ToolRegistry();
        const spyTool: CoreToolDefinition<Record<string, never>> = {
          name: 'never_run',
          riskClass: 'read',
          description: 'Should not run',
          inputSchema: z.object({}),
          describeActivity: () => ({ label: 'never_run' }),
          execute: async () => {
            calledAfterAbort = true;
            return { ok: true, output: 'ran' };
          },
        };
        reg2.register(spyTool as CoreToolDefinition);
        const [codemodeTool2] = createCodemodeTools({ registry: reg2 });
        const abortedParent = new AbortController();
        abortedParent.abort(new Error('cancelled'));
        const res2 = await codemodeTool2!.execute(
          { code: 'await tools.never_run({});' },
          { sessionId: 'cm-abort-2', workspaceRoot: ws, signal: abortedParent.signal },
        );
        expect(res2.ok).toBe(false);
        expect(calledAfterAbort).toBe(false);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  describe('Universal HTTP MCP server legacy SSE lifecycle, legacy batch, and Streamable HTTP protocol version checks', () => {
    test('deletes legacy SSE sessions on req.signal abort and body cancel so /mcp/messages rejects with 404', async () => {
      const ws = makeTempDir('gv-r6-http-legacy-');
      try {
        const handler = createUniversalHttpMcpHandler({
          tools: new ToolRegistry(),
          workspaceRoot: ws,
        });

        // Case 1: Disconnect via req.signal abort
        const ac = new AbortController();
        const sseReq = new Request('http://127.0.0.1/mcp/sse', { method: 'GET', signal: ac.signal });
        const sseResp = await handler.handle(sseReq);
        expect(sseResp.status).toBe(200);
        const sid1 = sseResp.headers.get('mcp-session-id')!;
        expect(sid1).toBeTruthy();
        expect(handler.getActiveSessionCount()).toBe(1);

        ac.abort();
        expect(handler.getActiveSessionCount()).toBe(0);
        const postAfterAbort = await handler.handle(
          new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid1)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
          }),
        );
        expect(postAfterAbort.status).toBe(404);

        // Case 2: Disconnect via response body cancel()
        const sseResp2 = await handler.handle(new Request('http://127.0.0.1/mcp/sse', { method: 'GET' }));
        const sid2 = sseResp2.headers.get('mcp-session-id')!;
        expect(handler.getActiveSessionCount()).toBe(1);
        await sseResp2.body?.cancel();
        expect(handler.getActiveSessionCount()).toBe(0);
        const postAfterCancel = await handler.handle(
          new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid2)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
          }),
        );
        expect(postAfterCancel.status).toBe(404);
        handler.close();
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });

    test('supports legacy 2024-11-05 JSON-RPC batch arrays on /mcp/messages with 1..maxBatchSize enforcement', async () => {
      const ws = makeTempDir('gv-r6-http-batch-');
      try {
        const handler = createUniversalHttpMcpHandler({
          tools: new ToolRegistry(),
          workspaceRoot: ws,
          maxBatchSize: 2,
        });
        const sseResp = await handler.handle(new Request('http://127.0.0.1/mcp/sse', { method: 'GET' }));
        const sid = sseResp.headers.get('mcp-session-id')!;
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        // Drain initial endpoint event
        const firstChunk = await reader.read();
        expect(decoder.decode(firstChunk.value)).toContain('event: endpoint');

        // Valid 2-item batch -> 202 and SSE receives array reply
        const batchResp = await handler.handle(
          new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([
              { jsonrpc: '2.0', id: 10, method: 'ping', params: {} },
              { jsonrpc: '2.0', id: 11, method: 'ping', params: {} },
            ]),
          }),
        );
        expect(batchResp.status).toBe(202);
        const batchChunk = await reader.read();
        const frameText = decoder.decode(batchChunk.value);
        const dataLine = frameText.split('\n').find((l) => l.startsWith('data: '))!;
        const parsedReplies = JSON.parse(dataLine.slice('data: '.length)) as Array<{ id: number }>;
        expect(parsedReplies.map((r) => r.id)).toEqual([10, 11]);

        // Empty batch -> 400
        const emptyResp = await handler.handle(
          new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '[]',
          }),
        );
        expect(emptyResp.status).toBe(400);

        // Oversized batch (3 > maxBatchSize=2) -> 400
        const overResp = await handler.handle(
          new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([
              { jsonrpc: '2.0', id: 1, method: 'ping' },
              { jsonrpc: '2.0', id: 2, method: 'ping' },
              { jsonrpc: '2.0', id: 3, method: 'ping' },
            ]),
          }),
        );
        expect(overResp.status).toBe(400);

        await reader.cancel();
        handler.close();
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });

    test('validates Streamable HTTP MCP-Protocol-Version on POST/GET/DELETE and defaults omitted header without session to 2025-03-26', async () => {
      const ws = makeTempDir('gv-r6-http-ver-');
      try {
        const handler = createUniversalHttpMcpHandler({
          tools: new ToolRegistry(),
          workspaceRoot: ws,
        });

        // 1. Unsupported version header -> HTTP 400 + UNSUPPORTED_PROTOCOL_VERSION (-32022) on POST, GET, DELETE
        for (const method of ['POST', 'GET', 'DELETE'] as const) {
          const resp = await handler.handle(
            new Request('http://127.0.0.1/mcp', {
              method,
              headers: {
                'MCP-Protocol-Version': '1999-01-01',
                ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
                ...(method === 'GET' ? { Accept: 'text/event-stream' } : {}),
              },
              ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) } : {}),
            }),
          );
          expect(resp.status).toBe(400);
          const json = (await resp.json()) as { error?: { code?: number } };
          expect(json.error?.code).toBe(MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION);
        }

        // 2. Session protocol mismatch -> HTTP 400 + HEADER_MISMATCH (-32020) on POST, GET, DELETE
        const initResp = await handler.handle(
          new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
          }),
        );
        expect(initResp.status).toBe(200);
        const sid = initResp.headers.get('mcp-session-id')!;

        for (const method of ['POST', 'GET', 'DELETE'] as const) {
          const mismatch = await handler.handle(
            new Request('http://127.0.0.1/mcp', {
              method,
              headers: {
                'Mcp-Session-Id': sid,
                'MCP-Protocol-Version': '2025-06-18',
                ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
                ...(method === 'GET' ? { Accept: 'text/event-stream' } : {}),
              },
              ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) } : {}),
            }),
          );
          expect(mismatch.status).toBe(400);
          const json = (await mismatch.json()) as { error?: { code?: number } };
          expect(json.error?.code).toBe(MCP_ERROR_CODES.HEADER_MISMATCH);
        }

        // 3. Omitted MCP-Protocol-Version without session defaults to 2025-03-26 (batch allowed!)
        const batchNoHeader = await handler.handle(
          new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([
              { jsonrpc: '2.0', id: 20, method: 'ping', params: {} },
              { jsonrpc: '2.0', id: 21, method: 'ping', params: {} },
            ]),
          }),
        );
        expect(batchNoHeader.status).toBe(200);
        const batchReplies = (await batchNoHeader.json()) as Array<{ id: number }>;
        expect(batchReplies.map((r) => r.id)).toEqual([20, 21]);

        handler.close();
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  describe('CodeIndexReindexScheduler pause transfer & unbuilt-index guard', () => {
    test('does not fabricate a 1-file index before initial buildFull() completes, and transfers pending debounced timers on pause()', async () => {
      const parent = makeTempDir('gv-r6-codeidx-');
      try {
        const ws = join(parent, 'ws');
        mkdirSync(join(ws, 'src'), { recursive: true });
        writeFileSync(join(ws, 'src', 'a.ts'), 'export function alphaOriginal() { return 1; }\n', 'utf8');
        writeFileSync(join(ws, 'src', 'b.ts'), 'export function betaSibling() { return 2; }\n', 'utf8');

        const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(parent, 'index.sqlite') });
        try {
          await store.setKeepCurrent(true);
          expect(await store.hasCompletedBuild()).toBe(false);

          // Unbuilt-index guard: notifyToolWrite must NOT fabricate a 1-file index
          let indexSingleCalls = 0;
          const origIndexSingle = store.indexSingleFile.bind(store);
          store.indexSingleFile = async (relPath, opts) => {
            indexSingleCalls += 1;
            return origIndexSingle(relPath, opts);
          };
          const unbuiltSched = new CodeIndexReindexScheduler(store, 0);
          unbuiltSched.notifyToolWrite({ path: 'src/a.ts' });
          expect((await store.status()).chunkCount).toBe(0);
          expect(indexSingleCalls).toBe(0);
          unbuiltSched.dispose();

          // Complete initial buildFull()
          await store.buildFull();
          expect(await store.hasCompletedBuild()).toBe(true);
          expect((await store.status()).fileCount).toBe(2);

          // Pause transfer: edit pending in debounce timer when pause() is called MUST trigger buildFull() on resume()
          writeFileSync(join(ws, 'src', 'a.ts'), 'export function alphaUpdatedAfterPause() { return 99; }\n', 'utf8');
          let buildDoneResolve!: () => void;
          const buildDone = new Promise<void>((r) => { buildDoneResolve = r; });
          let resumeBuilds = 0;
          const origBuildFull = store.buildFull.bind(store);
          store.buildFull = async (signal) => {
            resumeBuilds += 1;
            const rep = await origBuildFull(signal);
            buildDoneResolve();
            return rep;
          };

          const sched = new CodeIndexReindexScheduler(store, 60_000);
          sched.notifyToolWrite({ path: 'src/a.ts' });
          sched.pause();
          sched.resume();
          await buildDone;
          expect(resumeBuilds).toBe(1);

          const searchRes = await store.search('alphaUpdatedAfterPause');
          expect(searchRes.hits.length).toBeGreaterThan(0);
          expect(searchRes.hits[0]!.path).toBe('src/a.ts');
          sched.dispose();
        } finally {
          store.close();
        }
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });

  describe('OAuth refresh stale expiresAt & resource URL userinfo/fragment rejection', () => {
    test('clears stale expiresAt when expires_in is omitted so sibling refresh does not double-spend', async () => {
      const lockDir = makeTempDir('gv-r6-oauth-lock-');
      try {
        let refreshCalls = 0;
        let persisted: McpOAuthTokenRecord | undefined;
        const expiredToken: McpOAuthTokenRecord = {
          accessToken: 'old-access-token',
          tokenType: 'Bearer',
          refreshToken: 'refresh-tok-1',
          expiresAt: Date.now() - 60_000,
          resource: 'http://127.0.0.1:9999/mcp',
          issuer: 'http://127.0.0.1:9999/auth',
          clientId: 'client-r6',
          tokenEndpoint: 'http://127.0.0.1:9999/token',
          tokenEndpointAuthMethod: 'none',
        };
        const fakeFetch = (async (): Promise<Response> => {
          refreshCalls += 1;
          return Response.json({
            access_token: `rotated-access-${refreshCalls}`,
            refresh_token: `rotated-refresh-${refreshCalls}`,
            token_type: 'Bearer',
            // expires_in intentionally omitted
          });
        }) as unknown as typeof fetch;

        const first = await refreshMcpOAuthTokens(expiredToken, 'http://127.0.0.1:9999/mcp', {
          allowHttp: true,
          fetchImpl: fakeFetch,
          lockDir,
          loadLatestToken: () => persisted,
          saveToken: (u) => { persisted = u; },
        });
        expect(first.accessToken).toBe('rotated-access-1');
        expect(first.expiresAt).toBeUndefined();
        expect(refreshCalls).toBe(1);

        // Sibling process holding stale expiredToken re-reads persisted inside lock and sees stillFresh===true
        const sibling = await refreshMcpOAuthTokens(expiredToken, 'http://127.0.0.1:9999/mcp', {
          allowHttp: true,
          fetchImpl: fakeFetch,
          lockDir,
          loadLatestToken: () => persisted,
          saveToken: (u) => { persisted = u; },
        });
        expect(sibling.accessToken).toBe('rotated-access-1');
        expect(refreshCalls).toBe(1);
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
    });

    test('canonicalizeResourceUrl and oauthTokenMatchesServerUrl reject userinfo and fragments', () => {
      expect(() => canonicalizeResourceUrl('https://user:pass@mcp.example.com/api')).toThrow(/userinfo|fragment/i);
      expect(() => canonicalizeResourceUrl('https://user@mcp.example.com/api')).toThrow(/userinfo|fragment/i);
      expect(() => canonicalizeResourceUrl('https://mcp.example.com/api#frag')).toThrow(/userinfo|fragment/i);
      expect(canonicalizeResourceUrl('https://mcp.example.com/api/')).toBe('https://mcp.example.com/api');

      expect(oauthTokenMatchesServerUrl('https://user:pass@mcp.example.com/api', 'https://mcp.example.com/api')).toBe(false);
      expect(oauthTokenMatchesServerUrl('https://mcp.example.com/api', 'https://user@mcp.example.com/api')).toBe(false);
      expect(oauthTokenMatchesServerUrl('https://mcp.example.com/api#frag', 'https://mcp.example.com/api')).toBe(false);
      expect(oauthTokenMatchesServerUrl('https://mcp.example.com/api', 'https://mcp.example.com/api#frag')).toBe(false);
    });
  });

  describe('MCP elicitation validator fail-closed hardening', () => {
    test('rejects invalid required arrays, bad bounds and duplicate oneOf matches, and reads fields however a server describes them', () => {
      // 1. Invalid `required`
      expect(
        parseElicitationParams(1, 'srv', {
          message: 'bad required',
          requestedSchema: { type: 'object', properties: { a: { type: 'string' } }, required: 'a' },
        }).ok,
      ).toBe(false);
      expect(
        parseElicitationParams(2, 'srv', {
          message: 'dup required',
          requestedSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] },
        }).ok,
      ).toBe(false);
      expect(
        parseElicitationParams(3, 'srv', {
          message: 'unknown required',
          requestedSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] },
        }).ok,
      ).toBe(false);

      // 2. Non-integer/negative length/items bounds, non-finite numeric bounds, non-boolean uniqueItems
      for (const badField of [
        { type: 'string', minLength: -1 },
        { type: 'string', maxLength: 1.5 },
        { type: 'array', items: { type: 'string' }, minItems: -2 },
        { type: 'array', items: { type: 'string' }, maxItems: 2.5 },
        { type: 'array', items: { type: 'string' }, uniqueItems: 'yes' },
        { type: 'number', minimum: Number.NaN },
        { type: 'number', maximum: Number.POSITIVE_INFINITY },
        { type: 'number', exclusiveMinimum: '1' },
        { type: 'number', exclusiveMaximum: null },
      ]) {
        expect(
          validateElicitationContent({ type: 'object', properties: { f: badField } }, { f: 'x' }).ok,
        ).toBe(false);
      }

      // 3. A form is asked whatever else it says about its fields; only a field that is none of the known kinds can't be.
      for (const [field, fitting, other] of [
        [{ type: 'string', minimum: 1, examples: ['Ada'], format: 'nickname' }, 'Ada', 1],
        [{ type: 'string', pattern: '^[A-Z]+$' }, 'ADA', 'Ada'],
        [{ anyOf: [{ type: 'string', maxLength: 3 }, { type: 'null' }], default: null }, 'Ada', 'Grace'],
        [{ oneOf: [{ const: 'a', title: 'A', pattern: '.*' }] }, 'a', 'b'],
        [{ $ref: '#/$defs/Color' }, 'red', 'green'],
      ] as const) {
        const asked = parseElicitationParams(4, 'srv', {
          message: 'described in more words',
          requestedSchema: { type: 'object', properties: { f: field }, $defs: { Color: { enum: ['red', 'blue'] } } },
        });
        if (!asked.ok) throw new Error(asked.error);
        expect(validateElicitationContent(asked.request.requestedSchema, { f: fitting }).ok).toBe(true);
        expect(validateElicitationContent(asked.request.requestedSchema, { f: other }).ok).toBe(false);
      }
      expect(parseElicitationParams(5, 'srv', {
        message: 'an object',
        requestedSchema: { type: 'object', properties: { f: { type: 'object', properties: {} } } },
      }).ok).toBe(false);

      // 5. oneOf exact match count === 1 (duplicate matching consts must fail)
      const dupOneOfSchema = {
        type: 'object',
        properties: {
          choice: { oneOf: [{ const: 'dup', title: 'First' }, { const: 'dup', title: 'Second' }] },
        },
      };
      expect(validateElicitationContent(dupOneOfSchema, { choice: 'dup' }).ok).toBe(false);

      const validOneOfSchema = {
        type: 'object',
        properties: {
          choice: { oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] },
        },
        required: ['choice'],
      };
      expect(validateElicitationContent(validOneOfSchema, { choice: 'a' }).ok).toBe(true);
    });
  });

  describe('McpStdioPluginClient.request sync stdin.write failure cleanup', () => {
    test('clears timer and pending map entry when proc.stdin.write throws synchronously', async () => {
      const client = new McpStdioPluginClient({
        id: 'sync-write-fail',
        command: ['echo'],
        cwd: tmpdir(),
      });
      interface InternalStdioClient {
        proc: { stdin: { write: (data: string) => number } };
        pending: Map<number, unknown>;
      }
      const internal = client as unknown as InternalStdioClient;
      internal.proc = {
        stdin: {
          write: () => {
            throw new Error('EPIPE broken pipe');
          },
        },
      };

      await expect(client.request('ping', {}, 60_000)).rejects.toThrow(/EPIPE broken pipe/);
      expect(internal.pending.size).toBe(0);
    });
  });

  describe('McpHttpClient HTTP 202/empty rejection & stop() in-flight abort', () => {
    test('rejects HTTP 202, empty body, and invalid JSON-RPC envelope on request()', async () => {
      const ws = makeTempDir('gv-r6-http-202-');
      try {
        const client202 = new McpHttpClient(
          { id: 'c202', url: 'http://127.0.0.1:49991/mcp', cwd: ws },
          (async () => new Response(null, { status: 202 })) as unknown as typeof fetch,
        );
        await expect(client202.request('ping', {})).rejects.toThrow(/HTTP 202/);

        const clientEmpty = new McpHttpClient(
          { id: 'cempty', url: 'http://127.0.0.1:49991/mcp', cwd: ws },
          (async () => new Response('', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
        );
        await expect(clientEmpty.request('ping', {})).rejects.toThrow(/gave an empty answer/);

        const clientBadEnvelope = new McpHttpClient(
          { id: 'cbad', url: 'http://127.0.0.1:49991/mcp', cwd: ws },
          (async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
        );
        await expect(clientBadEnvelope.request('ping', {})).rejects.toThrow(/doesn't answer as an MCP server/);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });

    test('stop() aborts in-flight HTTP request signal immediately', async () => {
      const ws = makeTempDir('gv-r6-http-abort-');
      try {
        let seenSignal: AbortSignal | undefined;
        let markInFlight!: () => void;
        const inFlightReady = new Promise<void>((r) => { markInFlight = r; });

        const client = new McpHttpClient(
          { id: 'cabort', url: 'http://127.0.0.1:49992/mcp', cwd: ws },
          ((_input: string | URL | Request, init?: RequestInit) => {
            seenSignal = init?.signal ?? undefined;
            markInFlight();
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new Error('fetch aborted by stop()')),
                { once: true },
              );
            });
          }) as unknown as typeof fetch,
        );

        const reqPromise = client.request('tools/list', {});
        await inFlightReady;
        expect(seenSignal?.aborted).toBe(false);

        await client.stop();
        expect(seenSignal?.aborted).toBe(true);
        await expect(reqPromise).rejects.toThrow(/aborted/i);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });
});
