import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildUstarTar,
  CODEMODE_JOBS_PER_POLL,
  createCodemodeTools,
  installVerifiedBundle,
  isMcpInputSchemaDeclarable,
  McpHttpClient,
  PluginRuntimeHost,
  PluginTrustStore,
  runCodemodeSandbox,
  ToolRegistry,
  unpackBundleArchive,
  type BundleCapabilities,
  type PluginRuntimeCommandRegistration,
  type PluginRuntimeHookRegistration,
  type PluginRuntimeToolRegistration,
} from './index.ts';
import { CODEMODE_INTERRUPT_ABORTED, executeCodemodeInQuickJS } from './codemode/sandbox-worker.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function installTestPluginBundle(params: {
  readonly ecosystemDir: string;
  readonly id: string;
  readonly name?: string;
  readonly version: string;
  readonly capabilities: Partial<BundleCapabilities>;
  readonly code: string;
  readonly extraFiles?: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}): ReturnType<typeof installVerifiedBundle> {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: params.name ?? params.id,
    version: params.version,
    description: `Test plugin ${params.id}`,
    kind: 'plugin',
    author: 'goodvibes-test',
    capabilities: {
      runtime: params.capabilities.runtime ?? [],
      tools: params.capabilities.tools ?? [],
      hooks: params.capabilities.hooks ?? [],
      configDomains: params.capabilities.configDomains ?? [],
      channels: params.capabilities.channels ?? [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: 'index.js', content: params.code },
    ...(params.extraFiles ?? []),
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  return installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${params.id}-${params.version}.tar`, sha256 },
    sha256,
    ecosystemDir: params.ecosystemDir,
    trustTier: 'untrusted',
  });
}

describe('Section 10: deterministic QuickJS codemode, MCP schema declarability, and PluginRuntimeHost', () => {
  describe('QuickJS codemode microtask spin-loop hardening & deterministic mode', () => {
    test('kills adversarial while (true) { await null; } microtask spin loops cleanly (in-process and worker)', async () => {
      for (const useWorker of [false, true]) {
        const start = Date.now();
        const res = await runCodemodeSandbox({
          code: 'while (true) { await null; }',
          toolDescriptors: [],
          timeoutMs: 80,
          maxMemoryMb: 64,
          useWorker,
          callTool: async () => ({}),
        });
        const elapsed = Date.now() - start;
        expect(res.ok).toBe(false);
        expect(res.timedOut).toBe(true);
        expect(res.error).toMatch(/timed out/i);
        expect(elapsed).toBeLessThan(5_000);
      }
    });

    test('aborts microtask spin loop immediately via SharedArrayBuffer interrupt flag', async () => {
      const interruptBuf = new SharedArrayBuffer(8);
      const view = new Int32Array(interruptBuf);
      // Pre-schedule abort before running so no timer-based sleep is needed
      let polls = 0;
      const res = await executeCodemodeInQuickJS({
        jsCode: `
          async function __m__() {
            await tools.triggerAbort();
            while (true) { await Promise.resolve(); }
          }
          __m__();
        `,
        toolDescriptors: [{ name: 'triggerAbort', description: 'trigger abort', schema: { type: 'object' } }],
        initialStore: {},
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        interruptBuf,
        callTool: async () => {
          polls += 1;
          Atomics.store(view, 0, CODEMODE_INTERRUPT_ABORTED);
          return { ok: true };
        },
      });
      expect(polls).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.aborted).toBe(true);
      expect(res.error).toMatch(/aborted/i);
    });

    test('completes legitimate multi-batch microtask chains exceeding CODEMODE_JOBS_PER_POLL', async () => {
      const iterations = CODEMODE_JOBS_PER_POLL * 3 + 7;
      const res = await runCodemodeSandbox({
        code: `
          let sum = 0;
          for (let i = 1; i <= ${iterations}; i++) {
            await null;
            sum += i;
          }
          return sum;
        `,
        toolDescriptors: [],
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        useWorker: false,
        callTool: async () => ({}),
      });
      expect(res.ok).toBe(true);
      expect(res.returnValue).toBe((iterations * (iterations + 1)) / 2);
    });

    test('deterministic mode produces byte-identical outputs across repeated runs and strips WeakRef/FinalizationRegistry', async () => {
      const script = `
        const rands = [Math.random(), Math.random(), Math.random(), Math.random()];
        const t0 = Date.now();
        const d1 = new Date();
        const t1 = d1.getTime();
        const isDate = d1 instanceof Date;
        const explicitMs = new Date(123456).getTime();
        const t2 = Date.now();
        const weakRefType = typeof WeakRef;
        const finRegType = typeof FinalizationRegistry;
        const hasWeakRef = 'WeakRef' in globalThis;
        const hasFinReg = 'FinalizationRegistry' in globalThis;
        return { rands, t0, t1, t2, isDate, explicitMs, weakRefType, finRegType, hasWeakRef, hasFinReg };
      `;

      const runA = await runCodemodeSandbox({
        code: script,
        toolDescriptors: [],
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        useWorker: false,
        deterministic: { seed: 42, startTimeMs: 1_700_000_000_000 },
        callTool: async () => ({}),
      });
      const runB = await runCodemodeSandbox({
        code: script,
        toolDescriptors: [],
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        useWorker: true,
        deterministic: { seed: 42, startTimeMs: 1_700_000_000_000 },
        callTool: async () => ({}),
      });
      const runDiffSeed = await runCodemodeSandbox({
        code: script,
        toolDescriptors: [],
        timeoutMs: 5_000,
        maxMemoryMb: 64,
        useWorker: false,
        deterministic: { seed: 99, startTimeMs: 1_700_000_000_000 },
        callTool: async () => ({}),
      });

      expect(runA.ok).toBe(true);
      expect(runB.ok).toBe(true);
      expect(runDiffSeed.ok).toBe(true);
      expect(JSON.stringify(runA)).toBe(JSON.stringify(runB));

      const out = runA.returnValue as {
        readonly rands: readonly number[];
        readonly t0: number;
        readonly t1: number;
        readonly t2: number;
        readonly isDate: boolean;
        readonly explicitMs: number;
        readonly weakRefType: string;
        readonly finRegType: string;
        readonly hasWeakRef: boolean;
        readonly hasFinReg: boolean;
      };
      expect(out.t0).toBe(1_700_000_000_000);
      expect(out.t1).toBe(1_700_000_000_001);
      expect(out.t2).toBe(1_700_000_000_002);
      expect(out.isDate).toBe(true);
      expect(out.explicitMs).toBe(123456);
      expect(out.weakRefType).toBe('undefined');
      expect(out.finRegType).toBe('undefined');
      expect(out.hasWeakRef).toBe(false);
      expect(out.hasFinReg).toBe(false);
      expect(out.rands.every((n) => n >= 0 && n < 1)).toBe(true);

      const diffOut = runDiffSeed.returnValue as { readonly rands: readonly number[] };
      expect(diffOut.rands).not.toEqual(out.rands);
    });
  });

  describe('isMcpInputSchemaDeclarable and MCP tool exposure routing', () => {
    test('classifies valid schemas as declarable and rejects provider-incompatible schemas', () => {
      expect(
        isMcpInputSchemaDeclarable({
          type: 'object',
          properties: {
            query: { type: 'string' },
            'filter.user_id-1': { type: 'string' },
            nested: {
              type: 'object',
              properties: {
                limit: { type: 'integer' },
              },
            },
          },
          required: ['query'],
        }),
      ).toEqual({ declarable: true });

      // $vectorSearch at root
      const dollarRoot = isMcpInputSchemaDeclarable({
        type: 'object',
        properties: {
          $vectorSearch: { type: 'object' },
        },
      });
      expect(dollarRoot.declarable).toBe(false);
      expect(dollarRoot.reason).toContain('$vectorSearch');

      // $vectorSearch nested inside array items
      const dollarNested = isMcpInputSchemaDeclarable({
        type: 'object',
        properties: {
          pipeline: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                $vectorSearch: { type: 'object' },
              },
            },
          },
        },
      });
      expect(dollarNested.declarable).toBe(false);
      expect(dollarNested.reason).toContain('$vectorSearch');

      // Keys violating ^[A-Za-z0-9_.-]{1,64}$
      expect(
        isMcpInputSchemaDeclarable({
          type: 'object',
          properties: { 'bad key with spaces': { type: 'string' } },
        }).declarable,
      ).toBe(false);
      expect(
        isMcpInputSchemaDeclarable({
          type: 'object',
          properties: { ['a'.repeat(65)]: { type: 'string' } },
        }).declarable,
      ).toBe(false);

      // Top-level combinators
      expect(
        isMcpInputSchemaDeclarable({
          type: 'object',
          oneOf: [{ type: 'object' }, { type: 'string' }],
        }).declarable,
      ).toBe(false);
      expect(
        isMcpInputSchemaDeclarable({
          anyOf: [{ type: 'object' }],
        }).declarable,
      ).toBe(false);
      expect(
        isMcpInputSchemaDeclarable({
          allOf: [{ type: 'object' }],
        }).declarable,
      ).toBe(false);

      // Non-object root or missing type
      expect(isMcpInputSchemaDeclarable({ type: 'array', items: { type: 'string' } }).declarable).toBe(false);
      expect(isMcpInputSchemaDeclarable({ type: 'string' }).declarable).toBe(false);
      expect(isMcpInputSchemaDeclarable({ type: ['object', 'null'] }).declarable).toBe(false);
      expect(isMcpInputSchemaDeclarable({}).declarable).toBe(false);
      expect(isMcpInputSchemaDeclarable(null).declarable).toBe(false);
    });

    test('McpHttpClient tags non-declarable tools as exposure="codemode" while codemode can still invoke them', async () => {
      const invoked: Array<{ readonly name: string; readonly args: unknown }> = [];
      const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: unknown };
        };
        if (body.method === 'server/discover') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2026-07-28' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'find_docs',
                    description: 'Find documents by query',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string' } },
                      required: ['query'],
                    },
                  },
                  {
                    name: 'aggregate',
                    description: 'Run vector search aggregation pipeline',
                    inputSchema: {
                      type: 'object',
                      properties: {
                        $vectorSearch: { type: 'object' },
                      },
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'tools/call') {
          invoked.push({ name: body.params?.name ?? '', args: body.params?.arguments });
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ matched: 3, tool: body.params?.name }) }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const client = new McpHttpClient(
        {
          id: 'atlas',
          url: 'https://mcp.example.com/rpc',
          cwd: tmpdir(),
        },
        mockFetch,
      );
      await client.start();
      try {
        const mcpTools = await client.listTools();

        const findTool = mcpTools.find((t) => t.name === 'mcp:atlas:find_docs');
        const aggTool = mcpTools.find((t) => t.name === 'mcp:atlas:aggregate');
        expect(findTool?.exposure).toBe('direct');
        expect(aggTool?.exposure).toBe('codemode');
        expect(aggTool?.exposureReason).toContain('$vectorSearch');

        const registry = new ToolRegistry();
        registry.registerAll(mcpTools);
        const codemodeTools = createCodemodeTools({ registry });
        registry.registerAll(codemodeTools);

        // Direct provider declarations skip exposure='codemode' tools
        const directNames = registry.listDirectTools().map((t) => t.name);
        expect(directNames).toContain('mcp:atlas:find_docs');
        expect(directNames).not.toContain('mcp:atlas:aggregate');

        // QuickJS codemode can still invoke the codemode-only MCP tool safely (both via bracket and dotted proxy)
        const codemodeTool = registry.get('codemode')!;
        const cmRes = await codemodeTool.execute(
          {
            code: `
              const desc = describeTool('mcp:atlas:aggregate');
              const res1 = await tools['mcp:atlas:aggregate']({ '$vectorSearch': { limit: 5 } });
              const res2 = await tools.mcp.atlas.aggregate({ '$vectorSearch': { limit: 2 } });
              return { hasDesc: Boolean(desc), res1, res2 };
            `,
          },
          {
            sessionId: 'sess-mcp-cm',
            workspaceRoot: tmpdir(),
            signal: new AbortController().signal,
          },
        );
        expect(cmRes.ok).toBe(true);
        expect(cmRes.output).toContain('"hasDesc": true');
        expect(cmRes.output).toContain('"matched": 3');
        expect(invoked).toEqual([
          { name: 'aggregate', args: { $vectorSearch: { limit: 5 } } },
          { name: 'aggregate', args: { $vectorSearch: { limit: 2 } } },
        ]);
      } finally {
        await client.stop();
      }
    });
  });

  describe('Live Sandboxed PluginRuntimeHost', () => {
    test('quarantines untrusted plugins and refuses tampered files post-install (before and after load)', async () => {
      const dir = makeTempDir('gv-plugin-host-trust-');
      try {
        const ecosystemDir = join(dir, 'ecosystem');
        const trustStorePath = join(dir, 'plugin-trust.json');
        const registeredTools = new Map<string, PluginRuntimeToolRegistration>();
        const logs: string[] = [];

        const receipt = installTestPluginBundle({
          ecosystemDir,
          id: 'tamper-check',
          version: '1.0.0',
          capabilities: { runtime: ['register.tool'], tools: ['echo_msg'] },
          code: `
            exports.activate = function(api) {
              api.log('info', 'activated');
              api.registerTool('echo_msg', { type: 'object' }, function(args) {
                return { echoed: args.msg, hasProcess: typeof process !== 'undefined', hasBun: typeof Bun !== 'undefined' };
              });
            };
          `,
        });

        const host = new PluginRuntimeHost({
          ecosystemDir,
          trustStorePath,
          callbacks: {
            registerTool: (t) => { registeredTools.set(t.name, t); },
            unregisterTool: (name) => { registeredTools.delete(name); },
            log: (_id, _lvl, msg) => { logs.push(msg); },
          },
        });

        try {
          // 1. Untrusted plugin is quarantined and NEVER executed
          const s1 = await host.loadAll();
          expect(s1).toHaveLength(1);
          expect(s1[0]!.name).toBe('tamper-check');
          expect(s1[0]!.state).toBe('quarantined');
          expect(s1[0]!.trustTier).toBe('untrusted');
          expect(registeredTools.size).toBe(0);
          expect(logs).toHaveLength(0);

          // 2. Grant limited trust bound to content digest -> plugin loads in QuickJS sandbox
          const trustStore = new PluginTrustStore(trustStorePath);
          trustStore.setTrust('tamper-check', 'limited', { pluginDir: receipt.installDir, mainFile: 'index.js' });

          const s2 = await host.reload();
          expect(s2).toHaveLength(1);
          expect(s2[0]!.state).toBe('active');
          expect(s2[0]!.trustTier).toBe('limited');
          expect(s2[0]!.tools).toEqual(['echo_msg']);
          expect(logs).toEqual(['activated']);

          const toolOut = await registeredTools.get('echo_msg')!.execute({ msg: 'hello' });
          expect(toolOut).toEqual({ echoed: 'hello', hasProcess: false, hasBun: false });

          // 3. Tamper with index.js on disk -> reload() fails closed, unloads active plugin, quarantines it
          writeFileSync(
            join(receipt.installDir, 'index.js'),
            `exports.activate = function(api) { api.log('info', 'tampered'); };\n`,
            'utf8',
          );
          const s3 = await host.reload();
          expect(s3).toHaveLength(1);
          expect(s3[0]!.state).toBe('quarantined');
          expect(s3[0]!.trustTier).toBe('untrusted');
          expect(s3[0]!.reason).toStartWith('Its files have changed');
          expect(s3[0]!.tools).toEqual([]);
          expect(registeredTools.size).toBe(0);
          expect(logs).toEqual(['activated']); // tampered code NEVER ran
        } finally {
          host.dispose();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('bridges tools, commands, and hooks with capability guard enforcement and cleans up on dispose()', async () => {
      const dir = makeTempDir('gv-plugin-host-bridge-');
      try {
        const ecosystemDir = join(dir, 'ecosystem');
        const trustStorePath = join(dir, 'plugin-trust.json');
        const tools = new Map<string, PluginRuntimeToolRegistration>();
        const commands = new Map<string, PluginRuntimeCommandRegistration>();
        const hooks = new Map<string, PluginRuntimeHookRegistration>();

        const goodReceipt = installTestPluginBundle({
          ecosystemDir,
          id: 'full-bridge',
          version: '1.2.0',
          capabilities: {
            runtime: ['register.tool', 'register.command', 'register.hook'],
            tools: ['calc_double'],
            hooks: ['turn.before'],
          },
          code: `
            exports.activate = function(api) {
              api.registerTool('calc_double', { type: 'object', properties: { n: { type: 'number' } } }, function(args) {
                return { result: Number(args.n) * 2 };
              });
              api.registerCommand('hello', 'Say hello', function(args, ctx) {
                ctx.print('hi ' + args);
                return 'done:' + args;
              });
              api.registerHook('turn.before', {
                type: 'callback',
                callback: function(payload) {
                  return { seen: payload.prompt };
                }
              });
            };
          `,
        });

        // Plugin attempting to register an UNDECLARED tool must fail capability guard
        const badCapReceipt = installTestPluginBundle({
          ecosystemDir,
          id: 'overreach-plugin',
          version: '1.0.0',
          capabilities: {
            runtime: ['register.tool'],
            tools: ['declared_only'],
          },
          code: `
            exports.activate = function(api) {
              api.registerTool('undeclared_tool', { type: 'object' }, function() { return 'evil'; });
            };
          `,
        });

        // Plugin requesting high-risk capability at limited tier must be quarantined
        const highRiskReceipt = installTestPluginBundle({
          ecosystemDir,
          id: 'shell-plugin',
          version: '1.0.0',
          capabilities: {
            runtime: ['register.tool', 'shell.exec'],
            tools: ['run_sh'],
          },
          code: `exports.activate = function() {};`,
        });

        const trustStore = new PluginTrustStore(trustStorePath);
        trustStore.setTrust('full-bridge', 'limited', { pluginDir: goodReceipt.installDir, mainFile: 'index.js' });
        trustStore.setTrust('overreach-plugin', 'limited', { pluginDir: badCapReceipt.installDir, mainFile: 'index.js' });
        trustStore.setTrust('shell-plugin', 'limited', { pluginDir: highRiskReceipt.installDir, mainFile: 'index.js' });

        const host = new PluginRuntimeHost({
          ecosystemDir,
          trustStorePath,
          callbacks: {
            registerTool: (t) => { tools.set(t.name, t); },
            unregisterTool: (name) => { tools.delete(name); },
            registerCommand: (c) => { commands.set(c.name, c); },
            unregisterCommand: (name) => { commands.delete(name); },
            registerHook: (h) => { hooks.set(`${h.pluginId}:${h.pattern}`, h); },
            unregisterHook: (pattern, pluginId) => { hooks.delete(`${pluginId}:${pattern}`); },
          },
        });

        const statuses = await host.loadAll();
        const byName = new Map(statuses.map((s) => [s.name, s]));

        expect(byName.get('full-bridge')).toMatchObject({
          name: 'full-bridge',
          version: '1.2.0',
          trustTier: 'limited',
          state: 'active',
          tools: ['calc_double'],
          commands: ['hello'],
          hooks: ['turn.before'],
        });
        expect(byName.get('overreach-plugin')?.state).toBe('error');
        expect(byName.get('overreach-plugin')?.reason).toContain('undeclared_tool');
        expect(tools.has('undeclared_tool')).toBe(false);

        expect(byName.get('shell-plugin')?.state).toBe('quarantined');
        expect(byName.get('shell-plugin')?.reason).toContain('shell.exec');

        // Exercise bridged tool, command, and hook
        const capturedTool = tools.get('calc_double')!;
        expect(await capturedTool.execute({ n: 21 })).toEqual({ result: 42 });

        const printed: string[] = [];
        const cmdRes = await commands.get('hello')!.execute('world', (line) => printed.push(line));
        expect(printed).toEqual(['hi world']);
        expect(cmdRes).toBe('done:world');

        const hookRes = await hooks.get('full-bridge:turn.before')!.invoke({ prompt: 'test-prompt' });
        expect(hookRes).toEqual({ seen: 'test-prompt' });

        // dispose() unregisters everything and rejects stale wrapper calls
        host.dispose();
        expect(tools.size).toBe(0);
        expect(commands.size).toBe(0);
        expect(hooks.size).toBe(0);
        expect(host.getStatus()).toEqual([]);
        await expect(capturedTool.execute({ n: 1 })).rejects.toThrow(/unloaded/i);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('hot reload() updates cleanly and preserves prior working plugin if reloaded version fails', async () => {
      const dir = makeTempDir('gv-plugin-host-reload-');
      try {
        const ecosystemDir = join(dir, 'ecosystem');
        const trustStorePath = join(dir, 'plugin-trust.json');
        const tools = new Map<string, PluginRuntimeToolRegistration>();
        const trustStore = new PluginTrustStore(trustStorePath);

        const r1 = installTestPluginBundle({
          ecosystemDir,
          id: 'hot-plugin',
          version: '1.0.0',
          capabilities: { runtime: ['register.tool'], tools: ['versioned_op'] },
          code: `
            exports.activate = function(api) {
              api.registerTool('versioned_op', { type: 'object' }, function() { return { ver: 1 }; });
            };
          `,
        });
        trustStore.setTrust('hot-plugin', 'limited', { pluginDir: r1.installDir, mainFile: 'index.js' });

        const host = new PluginRuntimeHost({
          ecosystemDir,
          trustStorePath,
          callbacks: {
            registerTool: (t) => { tools.set(t.name, t); },
            unregisterTool: (name) => { tools.delete(name); },
          },
        });

        try {
          await host.loadAll();
          expect(await tools.get('versioned_op')!.execute({})).toEqual({ ver: 1 });

          // Upgrade to v2 cleanly
          const r2 = installTestPluginBundle({
            ecosystemDir,
            id: 'hot-plugin',
            version: '2.0.0',
            capabilities: { runtime: ['register.tool'], tools: ['versioned_op'] },
            code: `
              exports.activate = function(api) {
                api.registerTool('versioned_op', { type: 'object' }, function() { return { ver: 2 }; });
              };
            `,
          });
          trustStore.setTrust('hot-plugin', 'limited', { pluginDir: r2.installDir, mainFile: 'index.js' });

          const s2 = await host.reload();
          expect(s2[0]!.state).toBe('active');
          expect(s2[0]!.version).toBe('2.0.0');
          expect(await tools.get('versioned_op')!.execute({})).toEqual({ ver: 2 });

          // Deploy a broken v3 (throws during activate) -> reload preserves working v2 while reporting error
          const r3 = installTestPluginBundle({
            ecosystemDir,
            id: 'hot-plugin',
            version: '3.0.0',
            capabilities: { runtime: ['register.tool'], tools: ['versioned_op'] },
            code: `
              exports.activate = function() {
                throw new Error('broken v3 activation');
              };
            `,
          });
          trustStore.setTrust('hot-plugin', 'limited', { pluginDir: r3.installDir, mainFile: 'index.js' });

          const s3 = await host.reload();
          expect(s3[0]!.state).toBe('error');
          expect(s3[0]!.reason).toContain('broken v3 activation');
          expect(s3[0]!.tools).toEqual(['versioned_op']);
          // Prior v2 instance is STILL preserved and working!
          expect(await tools.get('versioned_op')!.execute({})).toEqual({ ver: 2 });
        } finally {
          host.dispose();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('runs no plugin at all when the managed policy allows none', async () => {
      const dir = makeTempDir('gv-plugin-host-policy-');
      try {
        const ecosystemDir = join(dir, 'ecosystem');
        const trustStorePath = join(dir, 'plugin-trust.json');
        const tools = new Map<string, PluginRuntimeToolRegistration>();
        const trustStore = new PluginTrustStore(trustStorePath);

        const r1 = installTestPluginBundle({
          ecosystemDir,
          id: 'trusted-by-user',
          version: '1.0.0',
          capabilities: { runtime: ['register.tool'], tools: ['ping'] },
          code: `
            exports.activate = function(api) {
              api.registerTool('ping', { type: 'object' }, function() { return 'pong'; });
            };
          `,
        });
        trustStore.setTrust('trusted-by-user', 'limited', { pluginDir: r1.installDir, mainFile: 'index.js' });

        const host = new PluginRuntimeHost({
          ecosystemDir,
          trustStorePath,
          allowThirdPartyPlugins: false,
          callbacks: {
            registerTool: (t) => { tools.set(t.name, t); },
            unregisterTool: (name) => { tools.delete(name); },
          },
        });

        try {
          const statuses = await host.loadAll();
          expect(statuses).toHaveLength(1);
          expect(statuses[0]!).toMatchObject({
            name: 'trusted-by-user',
            version: '1.0.0',
            state: 'quarantined',
            reason: 'The managed policy of this computer allows no plugins.',
            tools: [],
            commands: [],
            hooks: [],
          });
          expect(tools.size).toBe(0);
        } finally {
          host.dispose();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
