import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuiltinCoreTools, ToolRegistry } from './index.ts';
import { runCodemodeSandbox } from './codemode/index.ts';
import {
  CODEMODE_INTERRUPT_ABORTED,
  CODEMODE_INTERRUPT_TIMEOUT,
  executeCodemodeInQuickJS,
} from './codemode/sandbox-worker.ts';
import { CodeIndexStore } from './code-index/store.ts';
import { MCP_ERROR_CODES, MCP_META_PROTOCOL_VERSION_KEY } from './mcp/protocol.ts';
import { McpHttpClient } from './mcp-clients.ts';
import { createUniversalHttpMcpHandler, OperatorMcpServer } from './mcp-server.ts';
import { uninstallBundle, unpackBundleArchive } from './plugins/bundles.ts';
import { bundleLimitedPluginSource, loadLimitedPluginInSandbox } from './plugins/sandbox-worker.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTarEntry(opts: {
  readonly name: string;
  readonly typeFlag: string;
  readonly payload: Uint8Array;
}): Uint8Array {
  const enc = new TextEncoder();
  const header = new Uint8Array(512);
  header.set(enc.encode(opts.name.slice(0, 100)), 0);
  header.set(enc.encode('0000644\0'), 100);
  header.set(enc.encode('0000000\0'), 108);
  header.set(enc.encode('0000000\0'), 116);
  header.set(enc.encode(`${opts.payload.byteLength.toString(8).padStart(11, '0')}\0`), 124);
  header.set(enc.encode('00000000000\0'), 136);
  header.fill(32, 148, 156);
  header[156] = opts.typeFlag.charCodeAt(0);
  header.set(enc.encode('ustar\0'), 257);
  header.set(enc.encode('00'), 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
  const paddedLen = Math.ceil(opts.payload.byteLength / 512) * 512;
  const out = new Uint8Array(512 + paddedLen);
  out.set(header, 0);
  out.set(opts.payload, 512);
  return out;
}

function makePaxPayload(records: ReadonlyArray<readonly [string, string]>): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const [k, v] of records) {
    const body = `${k}=${v}\n`;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    let len = bodyBytes + 3;
    while (true) {
      const candidate = `${len} ${body}`;
      const actual = Buffer.byteLength(candidate, 'utf8');
      if (actual === len) {
        chunks.push(Buffer.from(candidate, 'utf8'));
        break;
      }
      len = actual;
    }
  }
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

const VALID_BUNDLE_MANIFEST_BYTES = new TextEncoder().encode(
  JSON.stringify({
    schemaVersion: 1,
    id: 'pax-test-bundle',
    name: 'PAX Test Bundle',
    version: '1.0.0',
    description: 'Regression test bundle for PAX parsing',
    author: 'goodvibes-test',
    kind: 'plugin',
    entry: 'index.js',
    capabilities: { runtime: [] },
  }),
);

describe('Milestone E R5 burn-down regressions', () => {
  describe('[P1-1] Codemode pre-abort & QuickJS bootstrap interrupt handling', () => {
    test('runCodemodeSandbox returns aborted immediately on pre-aborted signal (in-process and worker)', async () => {
      let called = false;
      const ac = new AbortController();
      ac.abort();

      for (const useWorker of [false, true]) {
        const res = await runCodemodeSandbox({
          code: 'await tools.ping(); return 42;',
          toolDescriptors: [{ name: 'ping', description: 'ping', schema: {} }],
          signal: ac.signal,
          useWorker,
          callTool: async () => {
            called = true;
            return { ok: true };
          },
        });
        expect(res.ok).toBe(false);
        expect(res.aborted).toBe(true);
        expect(res.error).toMatch(/aborted/i);
      }
      expect(called).toBe(false);
    });

    test('executeCodemodeInQuickJS handles pre-set abort and timeout interrupt flags before bootstrap', async () => {
      const abortBuf = new SharedArrayBuffer(8);
      Atomics.store(new Int32Array(abortBuf), 0, CODEMODE_INTERRUPT_ABORTED);
      const abortRes = await executeCodemodeInQuickJS({
        jsCode: 'async function __m__() { return 1; } __m__();',
        toolDescriptors: [],
        initialStore: {},
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        interruptBuf: abortBuf,
        callTool: async () => ({}),
      });
      expect(abortRes.ok).toBe(false);
      expect(abortRes.aborted).toBe(true);
      expect(abortRes.error).toMatch(/aborted/i);

      const timeoutBuf = new SharedArrayBuffer(8);
      Atomics.store(new Int32Array(timeoutBuf), 0, CODEMODE_INTERRUPT_TIMEOUT);
      const timeoutRes = await executeCodemodeInQuickJS({
        jsCode: 'async function __m__() { return 1; } __m__();',
        toolDescriptors: [],
        initialStore: {},
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        interruptBuf: timeoutBuf,
        callTool: async () => ({}),
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.timedOut).toBe(true);
      expect(timeoutRes.error).toMatch(/timed out/i);
    });

    test('executeCodemodeInQuickJS returns timedOut cleanly when interrupted during execution', async () => {
      const res = await executeCodemodeInQuickJS({
        jsCode: 'async function __m__() { while (true) {} } __m__();',
        toolDescriptors: [],
        initialStore: {},
        timeoutMs: 60,
        maxMemoryMb: 64,
        callTool: async () => ({}),
      });
      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.error).toMatch(/timed out/i);
    });
  });

  describe('[P1-2] undo_edit canonical workspace root relative path', () => {
    test('write, edit, and undo_edit produce clean relative paths when workspaceRoot is a symlink', async () => {
      const parentDir = makeTempDir('gv-r5-symlink-ws-');
      try {
        const realWs = join(parentDir, 'real-workspace');
        const linkWs = join(parentDir, 'ws-link');
        mkdirSync(realWs, { recursive: true });
        symlinkSync(realWs, linkWs);

        const tools = createBuiltinCoreTools();
        const byName = new Map(tools.map((t) => [t.name, t]));
        const ctx = {
          sessionId: 'sess-symlink-ws',
          workspaceRoot: linkWs,
          signal: new AbortController().signal,
        };

        const writeTool = byName.get('write')!;
        const editTool = byName.get('edit')!;
        const undoTool = byName.get('undo_edit')!;

        const wRes = await writeTool.execute({ path: 'sub/notes.txt', content: 'version-1\n' }, ctx);
        expect(wRes.ok).toBe(true);

        const eRes = await editTool.execute(
          { path: 'sub/notes.txt', target: 'version-1', replacement: 'version-2' },
          ctx,
        );
        expect(eRes.ok).toBe(true);
        expect(readFileSync(join(realWs, 'sub/notes.txt'), 'utf8')).toBe('version-2\n');

        const uRes = await undoTool.execute({ path: 'sub/notes.txt' }, ctx);
        expect(uRes.ok).toBe(true);
        expect(uRes.summary).toBe('sub/notes.txt');
        expect(uRes.output).toContain('sub/notes.txt');
        expect(uRes.output).not.toContain('..');
        expect(readFileSync(join(realWs, 'sub/notes.txt'), 'utf8')).toBe('version-1\n');
      } finally {
        rmSync(parentDir, { recursive: true, force: true });
      }
    });
  });

  describe('[P2-1] MCP NAMED_MCP_METHODS, Mcp-Name, and _meta protocolVersion parity', () => {
    test('server enforces Mcp-Name on named vs non-named methods and _meta protocolVersion consistency', async () => {
      const ws = makeTempDir('gv-r5-mcp-srv-');
      try {
        const registry = new ToolRegistry();
        registry.register({
          name: 'ping',
          riskClass: 'read',
          description: 'Returns pong',
          inputSchema: (await import('zod')).z.object({}),
          describeActivity: () => ({ label: 'ping' }),
          execute: async () => ({ ok: true, output: 'pong' }),
        });

        const server = new OperatorMcpServer({
          tools: registry,
          workspaceRoot: ws,
          prompts: [
            {
              name: 'greet',
              get: async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] }),
            },
          ],
          resources: [
            {
              uri: 'file:///demo.txt',
              name: 'demo',
              read: async () => ({ uri: 'file:///demo.txt', text: 'hello' }),
            },
          ],
        });

        // Non-named method with Mcp-Name MUST be rejected with HEADER_MISMATCH
        const nonNamed = await server.handleMessage(
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { protocolVersionHeader: '2026-07-28', routingMethodHeader: 'tools/list', routingNameHeader: 'ping' },
        );
        expect(nonNamed?.error?.code).toBe(MCP_ERROR_CODES.HEADER_MISMATCH);

        // Named methods with matching Mcp-Name MUST succeed
        const okTool = await server.handleMessage(
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ping', arguments: {} } },
          { protocolVersionHeader: '2026-07-28', routingMethodHeader: 'tools/call', routingNameHeader: 'ping' },
        );
        expect(okTool?.error).toBeUndefined();

        const okPrompt = await server.handleMessage(
          { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'greet', arguments: {} } },
          { protocolVersionHeader: '2026-07-28', routingMethodHeader: 'prompts/get', routingNameHeader: 'greet' },
        );
        expect(okPrompt?.error).toBeUndefined();

        const okRes = await server.handleMessage(
          { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'file:///demo.txt' } },
          { protocolVersionHeader: '2026-07-28', routingMethodHeader: 'resources/read', routingNameHeader: 'file:///demo.txt' },
        );
        expect(okRes?.error).toBeUndefined();

        // resources/read with mismatched Mcp-Name MUST be rejected with HEADER_MISMATCH
        const badRes = await server.handleMessage(
          { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'file:///demo.txt' } },
          { protocolVersionHeader: '2026-07-28', routingMethodHeader: 'resources/read', routingNameHeader: 'file:///other.txt' },
        );
        expect(badRes?.error?.code).toBe(MCP_ERROR_CODES.HEADER_MISMATCH);

        // MCP-Protocol-Version mismatching params._meta['io.modelcontextprotocol/protocolVersion'] MUST fail with HEADER_MISMATCH
        const metaMismatch = await server.handleMessage(
          {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/list',
            params: { _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: '2025-11-25' } },
          },
          { protocolVersionHeader: '2026-07-28' },
        );
        expect(metaMismatch?.error?.code).toBe(MCP_ERROR_CODES.HEADER_MISMATCH);

        // Unsupported _meta protocolVersion MUST fail with UNSUPPORTED_PROTOCOL_VERSION
        const metaUnsupported = await server.handleMessage(
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/list',
            params: { _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: '1999-01-01' } },
          },
          { protocolVersionHeader: '2026-07-28' },
        );
        expect(metaUnsupported?.error?.code).toBe(MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });

    test('McpHttpClient populates Mcp-Name for tools/call, prompts/get, and resources/read and round-trips against server', async () => {
      const ws = makeTempDir('gv-r5-mcp-cli-');
      try {
        const registry = new ToolRegistry();
        registry.register({
          name: 'echo',
          riskClass: 'read',
          description: 'Echoes input',
          inputSchema: (await import('zod')).z.object({ msg: (await import('zod')).z.string() }),
          describeActivity: () => ({ label: 'echo' }),
          execute: async (input) => ({ ok: true, output: String((input as { msg: string }).msg) }),
        });

        const httpHandler = createUniversalHttpMcpHandler({
          tools: registry,
          workspaceRoot: ws,
          prompts: [
            {
              name: 'welcome',
              get: async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'hello' } }] }),
            },
          ],
          resources: [
            {
              uri: 'file:///readme.md',
              name: 'readme',
              read: async () => ({ uri: 'file:///readme.md', text: 'docs' }),
            },
          ],
        });

        const observed: Array<{ readonly method: string | null; readonly name: string | null }> = [];
        const fetchImpl: typeof fetch = Object.assign(
          async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const req = new Request(
              typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
              init,
            );
            observed.push({
              method: req.headers.get('mcp-method'),
              name: req.headers.get('mcp-name'),
            });
            return httpHandler.handle(req);
          },
          { preconnect: fetch.preconnect },
        );

        const client = new McpHttpClient(
          {
            id: 'test-mcp',
            transport: 'http',
            cwd: ws,
            url: 'http://127.0.0.1:4100/mcp',
            preferredProtocolVersion: '2026-07-28',
          },
          fetchImpl,
        );
        try {
          await client.start();
          await client.request('tools/list', {});
          await client.request('tools/call', { name: 'echo', arguments: { msg: 'ok' } });
          await client.request('prompts/get', { name: 'welcome', arguments: {} });
          await client.request('resources/read', { uri: 'file:///readme.md' });

          expect(observed.find((o) => o.method === 'tools/list')?.name).toBeNull();
          expect(observed.find((o) => o.method === 'tools/call')?.name).toBe('echo');
          expect(observed.find((o) => o.method === 'prompts/get')?.name).toBe('welcome');
          expect(observed.find((o) => o.method === 'resources/read')?.name).toBe('file:///readme.md');
        } finally {
          await client.stop();
          httpHandler.close();
        }
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  describe('[P2-2] QuickJS plugin handle leak prevention on throw', () => {
    test('throwing getters during registration and deactivate lookup dispose cleanly without QuickJS GC/handle assertions', async () => {
      const dir = makeTempDir('gv-r5-plugin-leaks-');
      try {
        // Case 1: throwing getters on registerVirtualModel, registerChannelPlugin, registerHook, registerPanel
        const regDir = join(dir, 'reg');
        mkdirSync(regDir, { recursive: true });
        writeFileSync(
          join(regDir, 'index.js'),
          `
          exports.activate = function(api) {
            try {
              api.registerVirtualModel({
                id: 'vm-1',
                route: function() { return 'ok'; },
                get displayName() { throw new Error('boom-displayName'); },
              });
            } catch (_e) {}

            try {
              api.registerVirtualModel({
                id: 'vm-2',
                get route() { throw new Error('boom-route'); },
              });
            } catch (_e) {}

            try {
              api.registerChannelPlugin({
                id: 'ch-1',
                surface: 'chat',
                webhookPath: '/hook',
                get handleWebhook() { throw new Error('boom-webhook'); },
              });
            } catch (_e) {}

            try {
              api.registerHook('event.*', {
                type: 'callback',
                get callback() { throw new Error('boom-callback'); },
              });
            } catch (_e) {}

            try {
              api.registerPanel({
                id: 'p-1',
                title: 'Panel',
                get render() { throw new Error('boom-render'); },
              });
            } catch (_e) {}
          };
          `,
          'utf8',
        );

        const plugin = await loadLimitedPluginInSandbox({
          pluginId: 'leak-reg-test',
          pluginDir: regDir,
          trustTier: 'limited',
          declaredCapabilities: [
            'register.provider',
            'register.channel',
            'register.hook',
            'register.panel',
          ],
          host: {
            onVirtualModelRegistered: () => {
              throw new Error('host-reject');
            },
          },
        });
        plugin.dispose();

        // Case 2: throwing getter on exports.deactivate disposes cleanly, and timeout-tripping getters
        // in registration & deactivate lookup reject cleanly without QuickJS handle-leak assertions
        const deactThrowDir = join(dir, 'deact-throw');
        mkdirSync(deactThrowDir, { recursive: true });
        writeFileSync(
          join(deactThrowDir, 'index.js'),
          `
          Object.defineProperty(module.exports, 'activate', { value: function() {}, enumerable: true });
          Object.defineProperty(module.exports, 'deactivate', {
            get() { throw new Error('boom-deactivate'); },
            enumerable: true,
          });
          `,
          'utf8',
        );
        const deactThrowPlugin = await loadLimitedPluginInSandbox({
          pluginId: 'leak-deact-throw-test',
          pluginDir: deactThrowDir,
          trustTier: 'untrusted',
        });
        deactThrowPlugin.dispose();

        // Timeout-tripping getter during registerVirtualModel / registerChannelPlugin / registerHook / registerPanel / deactivate
        const timeoutCases: ReadonlyArray<{ readonly id: string; readonly src: string }> = [
          {
            id: 'timeout-vm',
            src: `
              exports.activate = function(api) {
                api.registerVirtualModel({
                  id: 'vm-timeout',
                  route: function() { return 'ok'; },
                  get displayName() { while (true) {} },
                });
              };
            `,
          },
          {
            id: 'timeout-channel',
            src: `
              exports.activate = function(api) {
                api.registerChannelPlugin({
                  id: 'ch-timeout',
                  surface: 'chat',
                  get webhookPath() { while (true) {} },
                  handleWebhook: function() { return 'ok'; },
                });
              };
            `,
          },
          {
            id: 'timeout-hook',
            src: `
              exports.activate = function(api) {
                api.registerHook('ev.*', {
                  get type() { while (true) {} },
                  callback: function() { return 'ok'; },
                });
              };
            `,
          },
          {
            id: 'timeout-panel',
            src: `
              exports.activate = function(api) {
                api.registerPanel({
                  id: 'p-timeout',
                  get title() { while (true) {} },
                  render: function() { return 'ok'; },
                });
              };
            `,
          },
          {
            id: 'timeout-deact',
            src: `
              Object.defineProperty(module.exports, 'activate', { value: function() {}, enumerable: true });
              Object.defineProperty(module.exports, 'deactivate', {
                get() { while (true) {} },
                enumerable: true,
              });
            `,
          },
        ];

        for (const tc of timeoutCases) {
          const tcDir = join(dir, tc.id);
          mkdirSync(tcDir, { recursive: true });
          writeFileSync(join(tcDir, 'index.js'), tc.src, 'utf8');
          await expect(
            loadLimitedPluginInSandbox({
              pluginId: tc.id,
              pluginDir: tcDir,
              trustTier: 'limited',
              timeoutMs: 40,
              declaredCapabilities: [
                'register.provider',
                'register.channel',
                'register.hook',
                'register.panel',
              ],
            }),
          ).rejects.toThrow(/timed out/i);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('[P3-1] PAX header prototype safety & ordering state machine', () => {
    test('parsePaxRecords uses null-prototype map so __proto__ key cannot pollute Object.prototype', () => {
      const paxPayload = makePaxPayload([
        ['__proto__', 'polluted'],
        ['constructor', 'bad'],
        ['path', 'goodvibes-bundle.json'],
      ]);
      const tar = concatBytes([
        makeTarEntry({ name: 'PaxHeader', typeFlag: 'x', payload: paxPayload }),
        makeTarEntry({ name: 'placeholder.json', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        new Uint8Array(1024),
      ]);

      const unpacked = unpackBundleArchive(tar);
      expect(unpacked.manifest.id).toBe('pax-test-bundle');
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
    });

    test('rejects consecutive x headers, g after pending x, dangling x at zero block, and dangling x at EOF', () => {
      const paxComment = makePaxPayload([['comment', 'meta']]);
      const paxPath = makePaxPayload([['path', 'goodvibes-bundle.json']]);

      // Consecutive 'x' headers
      const consecutiveX = concatBytes([
        makeTarEntry({ name: 'Pax1', typeFlag: 'x', payload: paxComment }),
        makeTarEntry({ name: 'Pax2', typeFlag: 'x', payload: paxPath }),
        makeTarEntry({ name: 'goodvibes-bundle.json', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        new Uint8Array(1024),
      ]);
      expect(() => unpackBundleArchive(consecutiveX)).toThrow(/consecutive PAX/i);

      // 'g' after pending 'x'
      const gAfterX = concatBytes([
        makeTarEntry({ name: 'Pax1', typeFlag: 'x', payload: paxPath }),
        makeTarEntry({ name: 'PaxGlobal', typeFlag: 'g', payload: paxComment }),
        makeTarEntry({ name: 'goodvibes-bundle.json', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        new Uint8Array(1024),
      ]);
      expect(() => unpackBundleArchive(gAfterX)).toThrow(/global PAX.*pending/i);

      // Dangling 'x' before zero block
      const danglingZero = concatBytes([
        makeTarEntry({ name: 'goodvibes-bundle.json', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        makeTarEntry({ name: 'PaxTrailing', typeFlag: 'x', payload: paxComment }),
        new Uint8Array(1024),
      ]);
      expect(() => unpackBundleArchive(danglingZero)).toThrow(/dangling PAX/i);

      // Dangling 'x' at EOF (no zero block)
      const danglingEof = concatBytes([
        makeTarEntry({ name: 'goodvibes-bundle.json', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        makeTarEntry({ name: 'PaxTrailing', typeFlag: 'x', payload: paxComment }),
      ]);
      expect(() => unpackBundleArchive(danglingEof)).toThrow(/dangling PAX/i);

      // Valid 'g' followed by 'x' followed by regular file succeeds
      const validGThenX = concatBytes([
        makeTarEntry({ name: 'PaxGlobal', typeFlag: 'g', payload: paxComment }),
        makeTarEntry({ name: 'PaxLocal', typeFlag: 'x', payload: paxPath }),
        makeTarEntry({ name: 'placeholder', typeFlag: '0', payload: VALID_BUNDLE_MANIFEST_BYTES }),
        new Uint8Array(1024),
      ]);
      expect(unpackBundleArchive(validGThenX).manifest.id).toBe('pax-test-bundle');
    });
  });

  describe('[P3-2] Segment-bounded .. traversal checks', () => {
    test('CodeIndexStore indexes ..foo.ts while rejecting ../escape.ts and ..', async () => {
      const parent = makeTempDir('gv-r5-dotdot-idx-');
      try {
        const ws = join(parent, 'ws');
        mkdirSync(ws, { recursive: true });
        writeFileSync(join(parent, 'escape.ts'), 'export const leaked = true;\n', 'utf8');
        writeFileSync(join(ws, '..foo.ts'), 'export function validDotDot() { return 1; }\n', 'utf8');

        const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(parent, 'index.db') });
        try {
          expect(await store.indexSingleFile('..foo.ts')).toBe('indexed');
          expect(await store.indexSingleFile('../escape.ts')).toBe('skipped');
          expect(await store.indexSingleFile('..')).toBe('skipped');
        } finally {
          store.close();
        }
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    test('bundleLimitedPluginSource allows ./..helper.js inside pluginDir while rejecting ../outside.js', async () => {
      const parent = makeTempDir('gv-r5-dotdot-plugin-');
      try {
        const pluginDir = join(parent, 'plugin');
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(parent, 'outside.js'), 'module.exports = { secret: 1 };\n', 'utf8');
        writeFileSync(join(pluginDir, '..helper.js'), 'module.exports = { ok: 42 };\n', 'utf8');
        writeFileSync(join(pluginDir, 'index.js'), "const h = require('./..helper.js'); exports.val = h.ok;\n", 'utf8');

        const bundled = await bundleLimitedPluginSource(pluginDir, 'index.js');
        expect(bundled.files).toContain('..helper.js');

        writeFileSync(join(pluginDir, 'escape.js'), "module.exports = require('../outside.js');\n", 'utf8');
        await expect(bundleLimitedPluginSource(pluginDir, 'escape.js')).rejects.toThrow(/escapes/i);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    test('uninstallBundle allows ..-prefixed dir inside bundlesRoot while rejecting escape dirs', () => {
      const ecoDir = makeTempDir('gv-r5-dotdot-bundle-');
      try {
        const bundlesRoot = join(ecoDir, 'bundles');
        const installedDir = join(ecoDir, 'installed');
        const validDir = join(bundlesRoot, '..weird-bundle');
        const escapeDir = join(ecoDir, 'outside-dir');
        mkdirSync(validDir, { recursive: true });
        mkdirSync(escapeDir, { recursive: true });
        mkdirSync(installedDir, { recursive: true });

        writeFileSync(
          join(installedDir, 'plugin-valid.json'),
          JSON.stringify({
            id: 'valid',
            name: 'Valid',
            version: '1.0.0',
            kind: 'plugin',
            installDir: validDir,
            installedAt: new Date().toISOString(),
            sha256: '0'.repeat(64),
            source: { type: 'local', path: validDir },
            capabilities: [],
          }),
          'utf8',
        );
        expect(uninstallBundle(ecoDir, 'valid', 'plugin')).toBe(true);

        writeFileSync(
          join(installedDir, 'plugin-escape.json'),
          JSON.stringify({
            id: 'escape',
            name: 'Escape',
            version: '1.0.0',
            kind: 'plugin',
            installDir: escapeDir,
            installedAt: new Date().toISOString(),
            sha256: '0'.repeat(64),
            source: { type: 'local', path: escapeDir },
            capabilities: [],
          }),
          'utf8',
        );
        expect(() => uninstallBundle(ecoDir, 'escape', 'plugin')).toThrow(/outside/i);
      } finally {
        rmSync(ecoDir, { recursive: true, force: true });
      }
    });
  });

  describe('[P3-3] .gitignore pattern anchoring & **/ matching', () => {
    test('anchors slash-containing patterns and matches **/ on segment boundaries only', async () => {
      const dir = makeTempDir('gv-r5-gitignore-');
      try {
        const ws = join(dir, 'ws');
        mkdirSync(join(ws, 'foo'), { recursive: true });
        mkdirSync(join(ws, 'baz', 'foo'), { recursive: true });
        mkdirSync(join(ws, 'a', 'b'), { recursive: true });
        mkdirSync(join(ws, 'a', 'x', 'y'), { recursive: true });
        mkdirSync(join(ws, 'xa'), { recursive: true });
        mkdirSync(join(ws, 'z', 'a'), { recursive: true });

        writeFileSync(
          join(ws, '.gitignore'),
          ['foo/bar.ts', '**/target.ts', 'a/**/deep.ts'].join('\n') + '\n',
          'utf8',
        );

        // foo/bar.ts -> anchored to root; baz/foo/bar.ts must NOT be ignored
        writeFileSync(join(ws, 'foo', 'bar.ts'), 'export const a = 1;\n', 'utf8');
        writeFileSync(join(ws, 'baz', 'foo', 'bar.ts'), 'export const b = 2;\n', 'utf8');

        // **/target.ts -> matches target.ts and a/b/target.ts, NOT xtarget.ts or a/xtarget.ts
        writeFileSync(join(ws, 'target.ts'), 'export const c = 3;\n', 'utf8');
        writeFileSync(join(ws, 'a', 'b', 'target.ts'), 'export const d = 4;\n', 'utf8');
        writeFileSync(join(ws, 'xtarget.ts'), 'export const e = 5;\n', 'utf8');
        writeFileSync(join(ws, 'a', 'xtarget.ts'), 'export const f = 6;\n', 'utf8');

        // a/**/deep.ts -> matches a/deep.ts and a/x/y/deep.ts, NOT xa/deep.ts, a/xdeep.ts, or z/a/deep.ts
        writeFileSync(join(ws, 'a', 'deep.ts'), 'export const g = 7;\n', 'utf8');
        writeFileSync(join(ws, 'a', 'x', 'y', 'deep.ts'), 'export const h = 8;\n', 'utf8');
        writeFileSync(join(ws, 'xa', 'deep.ts'), 'export const i = 9;\n', 'utf8');
        writeFileSync(join(ws, 'a', 'xdeep.ts'), 'export const j = 10;\n', 'utf8');
        writeFileSync(join(ws, 'z', 'a', 'deep.ts'), 'export const k = 11;\n', 'utf8');

        const store = new CodeIndexStore({ workspaceRoot: ws, dbPath: join(dir, 'index.db') });
        try {
          expect(await store.indexSingleFile('foo/bar.ts')).toBe('skipped');
          expect(await store.indexSingleFile('baz/foo/bar.ts')).toBe('indexed');

          expect(await store.indexSingleFile('target.ts')).toBe('skipped');
          expect(await store.indexSingleFile('a/b/target.ts')).toBe('skipped');
          expect(await store.indexSingleFile('xtarget.ts')).toBe('indexed');
          expect(await store.indexSingleFile('a/xtarget.ts')).toBe('indexed');

          expect(await store.indexSingleFile('a/deep.ts')).toBe('skipped');
          expect(await store.indexSingleFile('a/x/y/deep.ts')).toBe('skipped');
          expect(await store.indexSingleFile('xa/deep.ts')).toBe('indexed');
          expect(await store.indexSingleFile('a/xdeep.ts')).toBe('indexed');
          expect(await store.indexSingleFile('z/a/deep.ts')).toBe('indexed');
        } finally {
          store.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('[P3-4] read tool line-range edge cases', () => {
    test('returns explicit error on endLine < startLine and clean past-EOF message on startLine > lines.length', async () => {
      const ws = makeTempDir('gv-r5-read-range-');
      try {
        writeFileSync(join(ws, 'sample.txt'), 'line1\nline2\nline3', 'utf8');
        const readTool = createBuiltinCoreTools().find((t) => t.name === 'read')!;
        const ctx = {
          sessionId: 'sess-read-range',
          workspaceRoot: ws,
          signal: new AbortController().signal,
        };

        const inverted = await readTool.execute({ path: 'sample.txt', startLine: 3, endLine: 1 }, ctx);
        expect(inverted.ok).toBe(false);
        expect(inverted.error).toMatch(/endLine.*startLine/i);

        const pastEof = await readTool.execute({ path: 'sample.txt', startLine: 10 }, ctx);
        expect(pastEof.ok).toBe(true);
        expect(pastEof.summary).toBe('sample.txt (0/3 lines)');
        expect(pastEof.output).toMatch(/past end of file/i);
        expect(pastEof.output).not.toMatch(/10-3/);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });
});
