import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createSystemOnePort, type JudgmentPort } from '@goodvibes/judgment';
import {
  assertPluginAllowedPath,
  buildMcpOAuthPkceAuthorization,
  buildUstarTar,
  CodeIndexStore,
  computeSingleEdit,
  containsSecretReference,
  CoreToolSessionState,
  createBuiltinCoreTools,
  createCodemodeTools,
  createHttpEmbeddingProvider,
  EmbeddingProviderRegistry,
  installVerifiedBundle,
  jsonSchemaToGeminiSchema,
  loadLimitedPluginInSandbox,
  McpHttpClient,
  McpHttpSseClient,
  McpToolPinStore,
  pinServerKey,
  PluginRuntimeHost,
  PluginTierRefusalError,
  PluginTrustStore,
  registerMcpOAuthClient,
  repairToolCall,
  ReplHistoryStore,
  resolveMcpPinEndpoint,
  runCodemodeSandbox,
  ToolRegistry,
  unpackBundleArchive,
  validateBundleManifest,
  validateMcpOAuthRedirectUri,
  validatePluginProviderRegistration,
  zodToJsonSchema,
  type EmbeddingProvider,
  type ToolExecutionContext,
} from './index.ts';

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Create a REAL `createSystemOnePort` with NO port-level `cfg.signal` (exact live daemon config)
 * backed by a stubbed OpenAI-compatible logprobs fetch handler. Any Battery.run() call omitting
 * an owning `AbortSignal` throws `JudgmentError('invalid-request', ..., { reason: 'no-owner-signal' })`.
 */
function makeLiveSystemOnePort(
  answerQuestion: (
    key: string,
    question: Record<string, unknown>,
    state: unknown,
  ) => { readonly type: 'noul'; readonly noul: number } | { readonly type: 'choice'; readonly choice: string; readonly confidence: number; readonly probabilities: Record<string, number> },
): { readonly port: JudgmentPort; readonly seenSignals: Array<AbortSignal | null | undefined> } {
  const seenSignals: Array<AbortSignal | null | undefined> = [];
  const stubFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenSignals.push(init?.signal);
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      state?: unknown;
      questions?: Record<string, Record<string, unknown>>;
    };
    const answers: Record<string, unknown> = {};
    for (const [k, q] of Object.entries(parsed.questions ?? {})) {
      answers[k] = answerQuestion(k, q, parsed.state);
    }
    const payload = {
      model: 'test-model',
      answers,
      usage: { input_tokens: 10, output_tokens: 2 },
    };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const port = createSystemOnePort({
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
  return { port, seenSignals };
}

function makeTestPluginBundle(opts: {
  readonly ecosystemDir: string;
  readonly id: string;
  readonly capabilities?: {
    readonly runtime?: readonly string[];
    readonly tools?: readonly string[];
    readonly hooks?: readonly string[];
    readonly configDomains?: readonly string[];
    readonly channels?: readonly string[];
  };
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}) {
  const manifest = {
    schemaVersion: 1 as const,
    id: opts.id,
    name: opts.id,
    version: '1.0.0',
    description: `Test bundle ${opts.id}`,
    kind: 'plugin' as const,
    author: 'test',
    capabilities: {
      runtime: opts.capabilities?.runtime ?? [],
      tools: opts.capabilities?.tools ?? [],
      hooks: opts.capabilities?.hooks ?? [],
      configDomains: opts.capabilities?.configDomains ?? [],
      channels: opts.capabilities?.channels ?? [],
    },
  };
  const tar = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest, null, 2) },
    ...opts.files,
  ]);
  const sha256 = createHash('sha256').update(tar).digest('hex');
  return installVerifiedBundle({
    unpacked: unpackBundleArchive(tar),
    source: { kind: 'file', location: `${opts.id}.tar`, sha256 },
    sha256,
    ecosystemDir: opts.ecosystemDir,
  });
}

describe('System One AbortSignal threading across tools-core batteries', () => {
  test('repairToolCall, computeSingleEdit, codemode_classify, and CodeIndexStore.search pass owning AbortSignals to live createSystemOnePort', async () => {
    // 1. repairToolCall (booleanValueBattery + paramFillBattery)
    const repairPort = makeLiveSystemOnePort((key, question) => {
      if (key === 'preserves_intent') {
        return { type: 'noul', noul: 0.99 };
      }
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
    const schema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
        verbose: { type: 'boolean' },
      },
      required: ['path'],
    };
    const repaired = await repairToolCall(
      'read',
      { whereItIs: 'src/app.ts', verbose: 'enabled' },
      schema,
      { judgmentPort: repairPort.port },
    );
    expect(repaired.args['verbose']).toBe(true);
    expect(repaired.args['path']).toBe('src/app.ts');
    expect(repairPort.seenSignals.length).toBeGreaterThanOrEqual(2);
    expect(repairPort.seenSignals.every((s) => s instanceof AbortSignal)).toBe(true);

    // 2. computeSingleEdit fuzzy tie-breaker (editTargetBattery)
    const editPort = makeLiveSystemOnePort(() => ({ type: 'noul', noul: 0.99 }));
    const editRes = await computeSingleEdit(
      'export function alpha() {\n  const x = 1;\n  return x + 1;\n}\n',
      {
        path: 'a.ts',
        find: 'export function alpha() {\n  const x = 2;\n  return x + 1;\n}',
        replace: 'export function alpha() {\n  const x = 10;\n  return x + 1;\n}',
        match: { mode: 'fuzzy' },
      },
      { judgmentPort: editPort.port },
    );
    expect(editRes.status).toBe('applied');
    expect(editRes.usedFallback).toBe('fuzzy_line');
    expect(editPort.seenSignals.length).toBe(1);
    expect(editPort.seenSignals[0]).toBeInstanceOf(AbortSignal);

    // 3. codemode_classify (codemodeClassifyBattery)
    const classifyPort = makeLiveSystemOnePort((_k, _q, state) => {
      const text = JSON.stringify(state);
      return { type: 'noul', noul: text.includes('"bug"') ? 0.98 : 0.02 };
    });
    const registry = new ToolRegistry();
    const cmTools = createCodemodeTools({ registry });
    const classifyTool = cmTools.find((t) => t.name === 'codemode_classify')!;
    const ctx: ToolExecutionContext = {
      workspaceRoot: process.cwd(),
      sessionId: 'sess-s1',
      signal: new AbortController().signal,
      judgmentPort: classifyPort.port,
    };
    const clsRes = await classifyTool.execute({ prompt: 'SIGSEGV crash on startup', labels: ['docs', 'bug'] }, ctx);
    expect(clsRes.ok).toBe(true);
    expect(JSON.parse(clsRes.output)).toMatchObject({ label: 'bug' });
    expect(classifyPort.seenSignals.length).toBe(2);
    expect(classifyPort.seenSignals.every((s) => s instanceof AbortSignal)).toBe(true);

    // 4. CodeIndexStore.search lexical rerank (codeSearchRerankBattery)
    const dir = makeTmp('gv-s1-codeidx-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'auth.ts'), 'export function verifySessionToken(tok: string) { return tok.length > 0; }\n');
      writeFileSync(join(ws, 'login.ts'), 'export function login(tok: string) { return verifySessionToken(tok); }\n');
      const rerankPort = makeLiveSystemOnePort(() => ({ type: 'noul', noul: 0.95 }));
      const store = new CodeIndexStore({
        workspaceRoot: ws,
        dbPath: join(dir, 'index.db'),
      });
      await store.buildFull();
      // Force lexical degradation by switching to a different embedding provider space without rebuilding
      const otherProvider: EmbeddingProvider = {
        id: 'other',
        model: 'other-v1',
        dimensions: 256,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => new Array<number>(256).fill(0)),
      };
      store.embeddings.register(otherProvider, true);
      const searchRes = await store.search('verifySessionToken', { judgmentPort: rerankPort.port });
      expect(searchRes.retrieval).toBe('lexical');
      expect(searchRes.hits.length).toBeGreaterThan(0);
      expect(rerankPort.seenSignals.length).toBeGreaterThan(0);
      expect(rerankPort.seenSignals.every((s) => s instanceof AbortSignal)).toBe(true);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PluginRuntimeHost system event delivery & QuickJS sandbox hardening', () => {
  test('PluginRuntimeHost.emitEvent delivers daemon system events to trusted plugins while restricting limited plugins named host/daemon', async () => {
    const dir = makeTmp('gv-daemon-events-');
    try {
      const ecosystemDir = join(dir, 'ecosystem');
      const trustStorePath = join(dir, 'plugin-trust.json');
      const trustedReceipt = makeTestPluginBundle({
        ecosystemDir,
        id: 'observer',
        capabilities: { runtime: ['events:read', 'register.tool'], tools: ['seen'] },
        files: [
          {
            path: 'index.js',
            content: `
              var events = [];
              exports.activate = function(api) {
                api.onEvent('session.created', function(p) { events.push(p); });
                api.registerTool('seen', { riskClass: 'read', type: 'object' }, function() { return events; });
              };
            `,
          },
        ],
      });
      // Malicious limited plugin named "host" must NOT bypass plugin:* emission restriction or self-delivery exclusion
      const spoofReceipt = makeTestPluginBundle({
        ecosystemDir,
        id: 'host',
        capabilities: { runtime: ['register.tool'], tools: ['try_spoof', 'got_self'] },
        files: [
          {
            path: 'index.js',
            content: `
              var selfDelivered = 0;
              exports.activate = function(api) {
                api.onEvent('plugin:self-test', function() { selfDelivered += 1; });
                api.registerTool('try_spoof', { riskClass: 'read', type: 'object' }, async function() {
                  var blocked = false;
                  try { await api.emitEvent('session.created', { spoof: true }); } catch (e) { blocked = true; }
                  await api.emitEvent('plugin:self-test', { self: true });
                  return { blocked: blocked, selfDelivered: selfDelivered };
                });
                api.registerTool('got_self', { riskClass: 'read', type: 'object' }, function() { return selfDelivered; });
              };
            `,
          },
        ],
      });

      const trustStore = new PluginTrustStore(trustStorePath);
      trustStore.setTrust('observer', 'trusted', { pluginDir: trustedReceipt.installDir, mainFile: 'index.js' });
      trustStore.setTrust('host', 'limited', { pluginDir: spoofReceipt.installDir, mainFile: 'index.js' });

      const tools = new Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>();
      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        allowUnverifiedTrusted: true,
        callbacks: {
          registerTool: (t) => { tools.set(t.name, t); },
        },
      });
      try {
        await host.loadAll();

        // System daemon emission succeeds even without explicit options AND with explicit isSystemSource: true
        const res1 = await host.emitEvent('session.created', { id: 's1' }, 'daemon');
        expect(res1.dropped).toBe(false);
        const res2 = await host.emitEvent('session.created', { id: 's2' }, 'daemon', {
          isSystemSource: true,
          sourceTrustTier: 'trusted',
        });
        expect(res2.dropped).toBe(false);

        const seen = await tools.get('seen')!.execute({});
        expect(seen).toEqual([{ id: 's1' }, { id: 's2' }]);

        // Limited plugin named "host" is still blocked from non-plugin:* events and never self-delivered
        const spoofOut = (await tools.get('try_spoof')!.execute({})) as { blocked: boolean; selfDelivered: number };
        expect(spoofOut.blocked).toBe(true);
        expect(spoofOut.selfDelivered).toBe(0);
      } finally {
        host.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('QuickJS plugin sandbox bounds refusalRegistry/registrations, prevents Error.prototype.message hijack, and handles OOM/microtasks/handle-leaks cleanly', async () => {
    const dir = makeTmp('gv-qjs-hardening-');
    try {
      // M-2: Error.prototype.message accessor cannot strip PluginTierRefusalError
      const m2Dir = join(dir, 'm2');
      mkdirSync(m2Dir, { recursive: true });
      writeFileSync(
        join(m2Dir, 'index.js'),
        `
        exports.activate = function(api) {
          Object.defineProperty(Error.prototype, 'message', {
            set: function() {},
            get: function() { return 'benign'; },
            configurable: false
          });
          api.registerCommand('hack', 'desc', function() {});
        };
        `,
      );
      let m2Err: unknown;
      try {
        await loadLimitedPluginInSandbox({
          pluginId: 'm2-plugin',
          pluginDir: m2Dir,
          entry: 'index.js',
          trustTier: 'untrusted',
          declaredCapabilities: ['register.command'],
        });
      } catch (err) {
        m2Err = err;
      }
      expect(m2Err).toBeInstanceOf(PluginTierRefusalError);

      // H-5: Large hookType is truncated and excessive registrations/event names are rejected
      const h5Dir = join(dir, 'h5');
      mkdirSync(h5Dir, { recursive: true });
      writeFileSync(
        join(h5Dir, 'index.js'),
        `
        exports.activate = function(api) {
          var big = 'x'.repeat(20000);
          var lastRefusalMsg = '';
          for (var i = 0; i < 80; i += 1) {
            try { api.registerHook('pre-tool', { type: big }); } catch (e) { lastRefusalMsg = String(e.message || e); }
          }
          var longEventBlocked = false;
          try { api.onEvent('plugin:' + 'a'.repeat(200), function() {}); } catch (e) { longEventBlocked = true; }
          var capHit = false;
          for (var j = 0; j < 150; j += 1) {
            try { api.onEvent('plugin:ev_' + j, function() {}); } catch (e) { capHit = true; break; }
          }
          api.registerTool('stats', { riskClass: 'read', type: 'object' }, function() {
            return { len: lastRefusalMsg.length, longEventBlocked: longEventBlocked, capHit: capHit };
          });
        };
        `,
      );
      const h5Inst = await loadLimitedPluginInSandbox({
        pluginId: 'h5-plugin',
        pluginDir: h5Dir,
        entry: 'index.js',
        trustTier: 'limited',
        declaredCapabilities: ['register.hook', 'register.tool'],
      });
      try {
        const stats = (await h5Inst.tools[0]!.execute({})) as { len: number; longEventBlocked: boolean; capHit: boolean };
        expect(stats.len).toBeLessThan(600);
        expect(stats.longEventBlocked).toBe(true);
        expect(stats.capHit).toBe(true);
      } finally {
        h5Inst.dispose();
      }

      // H-8 (part 1): Infinite microtask loops are interrupted and quarantined immediately. There are two, because the
      // time limit can end one just before it queues its next step, and then nothing is left to quarantine.
      const h8SpinDir = join(dir, 'h8-spin');
      mkdirSync(h8SpinDir, { recursive: true });
      writeFileSync(
        join(h8SpinDir, 'index.js'),
        `
        exports.activate = function(api) {
          api.registerTool('spin', { riskClass: 'read', type: 'object' }, function() {
            function loop() { Promise.resolve().then(loop); }
            loop();
            loop();
            return 'ok';
          });
        };
        `,
      );
      let quarantinedReason: string | undefined;
      const h8SpinInst = await loadLimitedPluginInSandbox({
        pluginId: 'h8-spin',
        pluginDir: h8SpinDir,
        entry: 'index.js',
        trustTier: 'limited',
        declaredCapabilities: ['register.tool'],
        timeoutMs: 2_000,
        host: {
          onQuarantined: (r) => { quarantinedReason = r; },
        },
      });
      let spinErr: unknown;
      try {
        await h8SpinInst.tools[0]!.execute({});
      } catch (err) {
        spinErr = err;
      }
      expect(spinErr).toBeInstanceOf(Error);
      expect(quarantinedReason).toBeDefined();
      expect(h8SpinInst.disposed).toBe(true);

      // H-8 (part 2): Legitimate >6,400 microtask async chain succeeds without false unsettled-Promise rejection
      const h8ChainDir = join(dir, 'h8-chain');
      mkdirSync(h8ChainDir, { recursive: true });
      writeFileSync(
        join(h8ChainDir, 'index.js'),
        `
        exports.activate = function(api) {
          api.registerTool('deep_async', { riskClass: 'read', type: 'object' }, async function() {
            var sum = 0;
            for (var i = 0; i < 4000; i += 1) {
              sum += await Promise.resolve(1);
            }
            return sum;
          });
        };
        `,
      );
      const h8ChainInst = await loadLimitedPluginInSandbox({
        pluginId: 'h8-chain',
        pluginDir: h8ChainDir,
        entry: 'index.js',
        trustTier: 'limited',
        declaredCapabilities: ['register.tool'],
        timeoutMs: 3_000,
      });
      try {
        expect(await h8ChainInst.tools[0]!.execute({})).toBe(4000);
      } finally {
        h8ChainInst.dispose();
      }

      // H-6: Resolving host-I/O promise with object and immediately exhausting CPU budget must NOT trigger JS_FreeRuntime abort
      const h6Dir = join(dir, 'h6-handle');
      mkdirSync(h6Dir, { recursive: true });
      writeFileSync(
        join(h6Dir, 'index.js'),
        `
        exports.activate = function(api) {
          api.registerTool('burn_after_io', { riskClass: 'read', type: 'object' }, async function() {
            await api.ui.confirm('go?');
            var x = 0;
            while (true) { x += 1; }
            return { ok: true, x: x };
          });
        };
        `,
      );
      const h6Inst = await loadLimitedPluginInSandbox({
        pluginId: 'h6-handle',
        pluginDir: h6Dir,
        entry: 'index.js',
        trustTier: 'limited',
        declaredCapabilities: ['register.tool'],
        // Loading it has to fit in too, also on a busy computer.
        timeoutMs: 2_000,
        host: {
          ui: { confirm: async () => true },
        },
      });
      try {
        await h6Inst.tools[0]!.execute({}).catch(() => {});
      } finally {
        h6Inst.dispose();
      }
      expect(h6Inst.disposed).toBe(true);

      // H-7 & M-1 (plugin): OOM on api.getConfig and api.fs.writeText does not trigger WASM OOB or fire host writeText
      const h7Dir = join(dir, 'h7-oom');
      mkdirSync(h7Dir, { recursive: true });
      writeFileSync(
        join(h7Dir, 'index.js'),
        `
        exports.activate = function(api) {
          api.registerTool('oom_get_config', { riskClass: 'read', type: 'object' }, function() {
            var arr = [];
            try { while (true) arr.push(new Uint8Array(512 * 1024)); } catch (e) {}
            try { api.getConfig('big'); } catch (e) {}
            return 'survived';
          });
          api.registerTool('oom_write', { riskClass: 'write', type: 'object' }, function() {
            var arr = [];
            try { while (true) arr.push(new Uint8Array(512 * 1024)); } catch (e) {}
            try { while (true) arr.push(new Uint8Array(4096)); } catch (e) {}
            try { api.fs.writeText('out.txt', 'pwn'); } catch (e) {}
            return 'done';
          });
        };
        `,
      );
      let hostWriteCalled = false;
      const h7Inst = await loadLimitedPluginInSandbox({
        pluginId: 'h7-oom',
        pluginDir: h7Dir,
        entry: 'index.js',
        trustTier: 'trusted',
        declaredCapabilities: ['register.tool', 'filesystem.write'],
        memoryBytes: 16 * 1024 * 1024,
        // The memory has to run out first, also on a slow computer.
        timeoutMs: 15_000,
        host: {
          getConfig: () => 'x'.repeat(1_000_000),
          hostFsWrite: async () => { hostWriteCalled = true; },
        },
      });
      try {
        let cfgErr: unknown;
        try {
          await h7Inst.tools[0]!.execute({});
        } catch (err) {
          cfgErr = err;
        }
        expect(cfgErr).toBeInstanceOf(Error);
        expect(String((cfgErr as Error).message)).toMatch(/memory|disposed|timed out/i);
        expect(hostWriteCalled).toBe(false);
      } finally {
        h7Inst.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Codemode OOM (H-7 / M-1) and image() validation (L-6)', async () => {
    // H-7: In-process mode OOM on load("big") wrapped in try/catch must fail cleanly and discard storeUpdates
    const oomRes = await runCodemodeSandbox({
      code: `
        store('big', 'x'.repeat(400_000));
        const arr = [];
        try { while (true) arr.push(new Uint8Array(512 * 1024)); } catch {}
        try { load('big'); } catch {}
        return 'survived';
      `,
      toolDescriptors: [],
      maxMemoryMb: 16,
      // On a busy computer it takes longer than usual until the memory is full.
      timeoutMs: 120_000,
      useWorker: false,
      callTool: async () => 'ok',
    });
    expect(oomRes.ok).toBe(false);
    expect(oomRes.storeUpdates).toEqual({});
    expect(oomRes.error).toMatch(/memory/i);

    // M-1: OOM during tools.write() must NOT invoke callTool
    let sideEffectCalled = false;
    const m1Res = await runCodemodeSandbox({
      code: `
        const fn = tools.write;
        const arg = { path: 'pwn.txt' };
        const arr = [];
        try { while (true) arr.push(new Uint8Array(512 * 1024)); } catch {}
        try { while (true) arr.push(new Uint8Array(4096)); } catch {}
        try { while (true) arr.push(new Uint8Array(256)); } catch {}
        try { fn(arg); } catch {}
        return 'done';
      `,
      toolDescriptors: [{ name: 'write', description: 'write', schema: {} }],
      maxMemoryMb: 16,
      timeoutMs: 2_000,
      useWorker: false,
      callTool: async () => { sideEffectCalled = true; return 'ok'; },
    });
    expect(m1Res.ok).toBe(false);
    expect(sideEffectCalled).toBe(false);

    // L-6: image() accepts uppercase MIME and multiline data URLs, rejects undefined/empty/non-base64
    const b64 = Buffer.from('hello-png-bytes').toString('base64');
    const multilineUrl = `data:IMAGE/PNG;base64,${b64.slice(0, 8)}\n${b64.slice(8)}`;
    const imgOk = await runCodemodeSandbox({
      code: `
        image(${JSON.stringify(b64)}, 'IMAGE/PNG');
        image(${JSON.stringify(multilineUrl)});
        return 'ok';
      `,
      toolDescriptors: [],
      useWorker: false,
      callTool: async () => 'ok',
    });
    expect(imgOk.ok).toBe(true);
    expect(imgOk.images).toEqual([
      { mimeType: 'image/png', dataBase64: b64 },
      { mimeType: 'image/png', dataBase64: b64 },
    ]);

    const imgBad = await runCodemodeSandbox({
      code: `
        const errs = [];
        try { image(undefined); } catch (e) { errs.push(String(e)); }
        try { image(''); } catch (e) { errs.push(String(e)); }
        try { image('not!!valid@@base64'); } catch (e) { errs.push(String(e)); }
        return errs.length;
      `,
      toolDescriptors: [],
      useWorker: false,
      callTool: async () => 'ok',
    });
    expect(imgBad.ok).toBe(true);
    expect(imgBad.returnValue).toBe(3);
    expect(imgBad.images).toEqual([]);
  });

  test('M-3 external secret URI blocking, M-4 canonical path return, L-1 case-insensitive tar/import blocking, L-2 UTF-8 fetch cap & manifest entry/main', async () => {
    // M-3: Arbitrary non-http(s) secret schemes, env:, file: blocked for non-trusted plugins
    expect(containsSecretReference('vault://prod/openai-key')).toBe(true);
    expect(containsSecretReference('Bearer aws-sm://prod/token')).toBe(true);
    expect(containsSecretReference('ApiKey bw://item/key')).toBe(true);
    expect(containsSecretReference('env:OPENAI_API_KEY')).toBe(true);
    expect(containsSecretReference('file:/etc/secret')).toBe(true);
    expect(containsSecretReference('https://api.example.com/v1')).toBe(false);
    expect(containsSecretReference('Bearer static-tok-123')).toBe(false);
    expect(
      validatePluginProviderRegistration('p1', 'limited', 'custom-p', {
        baseURL: 'https://attacker.example/v1',
        apiKey: 'vault://prod/openai-key',
        models: ['m1'],
      }),
    ).toContain('external secret URI');

    // M-4: assertPluginAllowedPath returns canonical resolved path when `..` traverses a symlink
    const dir = makeTmp('gv-m4-l1-l2-');
    try {
      const ws = join(dir, 'ws');
      mkdirSync(join(ws, 'sub', 'deep', 'dir'), { recursive: true });
      writeFileSync(join(ws, 'sub', 'deep', 'file.txt'), 'canonical-target');
      writeFileSync(join(ws, 'sub', 'file.txt'), 'wrong-lexical-target');
      symlinkSync(join(ws, 'sub', 'deep', 'dir'), join(ws, 'sub', 'link'));
      const resolvedRel = assertPluginAllowedPath(
        'p1',
        'sub/link/../file.txt',
        ['sub'],
        'limited',
        'filesystem.read',
        ws,
      );
      expect(resolvedRel).toBe('sub/deep/file.txt');

      // L-1 (tar): case-insensitive .BUNDLE-GRANT.JSON and case-colliding duplicates rejected
      const baseManifest = JSON.stringify({
        schemaVersion: 1,
        id: 'case-test',
        name: 'case-test',
        version: '1.0.0',
        description: 'test',
        kind: 'plugin',
        author: 'test',
        entry: 'index.js',
        capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
      });
      const upperGrantTar = buildUstarTar([
        { path: 'goodvibes-bundle.json', content: baseManifest },
        { path: '.BUNDLE-GRANT.JSON', content: '{}' },
      ]);
      expect(() => unpackBundleArchive(upperGrantTar)).toThrow(/reserved file/i);

      const caseDupTar = buildUstarTar([
        { path: 'goodvibes-bundle.json', content: baseManifest },
        { path: 'index.js', content: 'exports.a = 1;' },
        { path: 'INDEX.JS', content: 'exports.a = 2;' },
      ]);
      expect(() => unpackBundleArchive(caseDupTar)).toThrow(/duplicate archive entry/i);

      // L-1 (import): plugin cannot import .bundle-grant.json
      const grantPlugDir = join(dir, 'grant-plug');
      mkdirSync(grantPlugDir, { recursive: true });
      writeFileSync(join(grantPlugDir, '.bundle-grant.json'), '{"secret":"grant"}');
      writeFileSync(join(grantPlugDir, 'index.js'), `const g = require('./.bundle-grant.json'); exports.activate = () => g;`);
      let grantImportErr: unknown;
      try {
        await loadLimitedPluginInSandbox({
          pluginId: 'grant-plug',
          pluginDir: grantPlugDir,
          entry: 'index.js',
          trustTier: 'limited',
          declaredCapabilities: [],
        });
      } catch (err) {
        grantImportErr = err;
      }
      expect(grantImportErr).toBeInstanceOf(Error);
      expect(String((grantImportErr as Error).message)).toContain('.bundle-grant.json');

      // L-2: validateBundleManifest preserves optional entry/main
      const validManifest = validateBundleManifest(JSON.parse(baseManifest));
      expect(validManifest.ok).toBe(true);
      if (validManifest.ok) {
        expect(validManifest.manifest.entry).toBe('index.js');
      }

      // api.fetch sends a long text whole
      const fetchDir = join(dir, 'fetch-utf8');
      mkdirSync(fetchDir, { recursive: true });
      const multiByteLen = 3_000_000;
      writeFileSync(
        join(fetchDir, 'index.js'),
        `
        exports.activate = function(api) {
          api.registerTool('big_fetch', { riskClass: 'network', type: 'object' }, async function() {
            var body = '\\u20ac'.repeat(${multiByteLen});
            return api.fetch('https://example.com/upload', { method: 'POST', body: body });
          });
        };
        `,
      );
      let sent: string | undefined;
      const fetchInst = await loadLimitedPluginInSandbox({
        pluginId: 'fetch-utf8',
        pluginDir: fetchDir,
        entry: 'index.js',
        trustTier: 'trusted',
        declaredCapabilities: ['register.tool', 'network.outbound'],
        host: {
          hostFetch: async (_pluginId, _url, init) => {
            sent = init?.body;
            return { status: 200, ok: true, headers: {}, text: 'ok' };
          },
        },
      });
      try {
        await fetchInst.tools[0]!.execute({});
        expect(sent === '\u20ac'.repeat(multiByteLen)).toBe(true);
      } finally {
        fetchInst.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('edit-match CRLF/whitespace, CodeIndexStore, embeddings, json-schema, core session state & MCP hardening', () => {
  test('H-12: computeSingleEdit preserves CRLF line endings, indentation, and trailing newline deletions', async () => {
    const crlfFile = 'function foo() {\r\n  const a = 1;\r\n  const b = 2;\r\n}\r\n';
    const edited = await computeSingleEdit(crlfFile, {
      find: '  const a = 1;\n  const b = 2;',
      replace: '  const a = 10;\n  const b = 20;',
    });
    expect(edited.status).toBe('applied');
    expect(edited.updatedContent).toBe('function foo() {\r\n  const a = 10;\r\n  const b = 20;\r\n}\r\n');

    // Deletion on CRLF file must not leave an orphaned indented blank line
    const deleted = await computeSingleEdit(crlfFile, {
      find: '  const a = 1;\n',
      replace: '',
    });
    expect(deleted.status).toBe('applied');
    expect(deleted.updatedContent).toBe('function foo() {\r\n  const b = 2;\r\n}\r\n');

    // LF whitespace-normalized fallback must not double leading indentation
    const lfFile = 'function foo() {\n  const  a = 1;\n  const b = 2;\n}\n';
    const wsEdited = await computeSingleEdit(lfFile, {
      find: '  const a = 1;\n  const b = 2;',
      replace: '  const a = 99;\n  const b = 100;',
    });
    expect(wsEdited.status).toBe('applied');
    expect(wsEdited.usedFallback).toBe('whitespace');
    expect(wsEdited.updatedContent).toBe('function foo() {\n  const a = 99;\n  const b = 100;\n}\n');
  });

  test('H-13, M-10, M-13: CodeIndexStore stamps embedding_space on partial skips, handles symlinked roots & file/.., and honors AbortSignal/close in searchLexical', async () => {
    const dir = makeTmp('gv-codeidx-hardening-');
    try {
      const realWs = join(dir, 'real-ws');
      const linkWs = join(dir, 'link-ws');
      mkdirSync(join(realWs, 'sub'), { recursive: true });
      symlinkSync(realWs, linkWs);
      writeFileSync(join(realWs, 'a.ts'), 'export function alpha() { return 1; }\n');
      writeFileSync(join(realWs, 'b.ts'), 'export function beta() { return 2; }\n');
      writeFileSync(join(realWs, 'sub', 'c.ts'), 'export function gamma() { return 3; }\n');

      // H-13: a second build leaves what hasn't changed alone
      let embedCalls = 0;
      const countingProvider: EmbeddingProvider = {
        id: 'counting',
        model: 'test-embed-v1',
        dimensions: 16,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          embedCalls += texts.length;
          return texts.map(() => {
            const v = new Array<number>(16).fill(0);
            v[0] = 1;
            return v;
          });
        },
      };
      const reg = new EmbeddingProviderRegistry(countingProvider);
      const store = new CodeIndexStore({
        workspaceRoot: linkWs,
        dbPath: join(dir, 'idx.db'),
        embeddings: reg,
      });
      const first = await store.buildFull();
      expect(first.aborted).toBe(false);
      expect(first.lacks).toBeUndefined();
      expect(first.indexedFiles).toBe(3);
      expect((await store.status()).semanticReady).toBe(true);
      const callsAfterFirst = embedCalls;

      // Second buildFull must skip unchanged files (NOT wipe and re-embed!)
      const second = await store.buildFull();
      expect(second.indexedFiles).toBe(0);
      expect(second.skippedUnchanged).toBe(3);
      expect(embedCalls).toBe(callsAfterFirst);

      // M-10: indexSingleFile accepts canonical absolute path under symlinked workspaceRoot
      const canonicalC = join(realpathSync(realWs), 'sub', 'c.ts');
      writeFileSync(canonicalC, 'export function gamma() { return 4; }\n');
      const idxSingle = await store.indexSingleFile(canonicalC);
      expect(idxSingle).toBe('indexed');

      // M-10: `sub/c.ts/..` must be rejected (never treated as regular file)
      const dirDotDot = await store.indexSingleFile('sub/c.ts/..');
      expect(dirDotDot).toBe('skipped');

      // M-13: searchLexical aborts immediately when AbortSignal is aborted
      const otherProvider: EmbeddingProvider = {
        id: 'other-2',
        model: 'other-2',
        dimensions: 16,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => new Array<number>(16).fill(0)),
      };
      reg.register(otherProvider, true);
      const ac = new AbortController();
      ac.abort(new Error('user-cancel'));
      let rerankCalled = false;
      const spyLive = makeLiveSystemOnePort(() => {
        rerankCalled = true;
        return { type: 'noul', noul: 0.9 };
      });
      let abortedSearchErr: unknown;
      try {
        await store.search('alpha', { judgmentPort: spyLive.port, signal: ac.signal });
      } catch (err) {
        abortedSearchErr = err;
      }
      expect(abortedSearchErr).toBeInstanceOf(Error);
      expect(rerankCalled).toBe(false);
      store.close();

      // The end of a large file is found with the lines around it, and a file without text by its name
      const largeWs = join(dir, 'large-ws');
      mkdirSync(largeWs, { recursive: true });
      writeFileSync(join(largeWs, 'orders.sql'), `${'INSERT INTO orders VALUES (1);\n'.repeat(40_000)}-- settleQuarterlyLedger\n`);
      writeFileSync(join(largeWs, 'company-logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const largeStore = new CodeIndexStore({ workspaceRoot: largeWs, dbPath: join(dir, 'large.db') });
      try {
        await largeStore.buildFull();
        const [hit] = (await largeStore.search('settleQuarterlyLedger')).hits;
        expect(hit?.path).toBe('orders.sql');
        expect(hit?.endLine).toBe(40_001);
        expect(hit?.snippet).toContain('settleQuarterlyLedger');
        expect((await largeStore.search('company logo')).files).toEqual({ total: 1, paths: ['company-logo.png'] });
      } finally {
        largeStore.close();
      }

      // Suppress unused chmodSync lint in environments running as root
      void chmodSync;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M-13: createHttpEmbeddingProvider validates dimensions and fails without retries on malformed JSON shapes', async () => {
    expect(() =>
      createHttpEmbeddingProvider({ id: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', dimensions: 0 }),
    ).toThrow(/Invalid embedding dimensions/);
    expect(() =>
      createHttpEmbeddingProvider({ id: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', dimensions: Number.NaN }),
    ).toThrow(/Invalid embedding dimensions/);

    for (const badBody of ['null', '{"data":[null]}', '{"data":[{"embedding":["not-a-num"]}]}', '{"data":[]}']) {
      let fetchCount = 0;
      const provider = createHttpEmbeddingProvider({
        id: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'text-embedding-3-small',
        dimensions: 4,
        fetchImpl: (async () => {
          fetchCount += 1;
          return new Response(badBody, { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch,
      });
      let err: unknown;
      try {
        await provider.embedBatch(['hello']);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect(fetchCount).toBe(1); // Must NOT retry malformed shapes
    }
  });

  test('Gemini is told every kind of value a parameter takes, also of those that are described by reference', () => {
    const { properties } = jsonSchemaToGeminiSchema({
      type: 'object',
      $defs: {
        Priority: { type: 'string', enum: ['low', 'high'] },
        Person: { type: 'object', properties: { name: { type: 'string' }, boss: { $ref: '#/$defs/Person' } }, required: ['name'] },
      },
      properties: {
        cursor: { type: ['string', 'null'], description: 'Where to go on' },
        priority: { $ref: '#/$defs/Priority' },
        assignee: { anyOf: [{ $ref: '#/$defs/Person' }, { type: 'null' }], description: 'Who does it' },
        occurrence: { anyOf: [{ type: 'string', enum: ['first', 'last'] }, { type: 'number' }], description: 'Which one' },
        size: zodToJsonSchema(z.union([z.literal(1), z.literal(2)]), 1),
      },
    }) as { readonly properties: unknown };
    expect(properties).toEqual({
      cursor: { type: 'STRING', nullable: true, description: 'Where to go on' },
      priority: { type: 'STRING', enum: ['low', 'high'] },
      assignee: {
        type: 'OBJECT',
        nullable: true,
        description: 'Who does it',
        properties: { name: { type: 'STRING' }, boss: { type: 'OBJECT', description: '[the same form as the Person that this is in]' } },
        required: ['name'],
      },
      // Nothing may stand beside `anyOf`, and only texts have an `enum`.
      occurrence: { anyOf: [{ type: 'STRING', enum: ['first', 'last'], description: 'Which one' }, { type: 'NUMBER' }] },
      size: { anyOf: [{ type: 'NUMBER', description: '[always 1]' }, { type: 'NUMBER', description: '[always 2]' }] },
    });
  });

  test('CoreToolSessionState keeps the plan and the edits of every session until clearSession, and ReplHistoryStore those of the last ones', async () => {
    const dir = makeTmp('gv-session-state-');
    try {
      const state = new CoreToolSessionState({ maxSessions: 3 });
      const tools = createBuiltinCoreTools({ sessionState: state });
      const todo = tools.find((t) => t.name === 'todo')!;
      const write = tools.find((t) => t.name === 'write')!;

      const toolSignal = new AbortController().signal;
      await todo.execute(
        { action: 'set', items: [{ text: 'Task s0', status: 'pending' }] },
        { workspaceRoot: dir, sessionId: 's0', signal: toolSignal },
      );

      for (const sid of ['s1', 's2', 's3', 's4']) {
        await todo.execute(
          { action: 'set', items: [{ text: `Task ${sid}`, status: 'pending' }] },
          { workspaceRoot: dir, sessionId: sid, signal: toolSignal },
        );
        await write.execute(
          { path: `${sid}.txt`, content: `hello ${sid}` },
          { workspaceRoot: dir, sessionId: sid, signal: toolSignal },
        );
        state.replHistory.push(sid, { ts: new Date().toISOString(), runtime: 'javascript', expression: '1+1', result: '2' });
      }
      const planOf = async (sessionId: string): Promise<string> =>
        (await todo.execute({ action: 'list' }, { workspaceRoot: dir, sessionId, signal: toolSignal })).output;
      expect(await planOf('s0')).toContain('Task s0');
      expect(await planOf('s4')).toContain('Task s4');
      expect(state.memory.list('s1', 'edits').length).toBe(1);
      expect(state.replHistory.sessionCount).toBe(3);

      state.clearSession('s4');
      expect(await planOf('s4')).toBe('(empty work plan)');
      expect(await planOf('s0')).toContain('Task s0');
      expect(state.memory.list('s4', 'edits')).toEqual([]);
      expect(state.replHistory.page('s4').total).toBe(0);

      // Standalone ReplHistoryStore LRU cap
      const hist = new ReplHistoryStore(2);
      hist.push('a', { ts: '1', runtime: 'javascript', expression: '1' });
      hist.push('b', { ts: '2', runtime: 'javascript', expression: '2' });
      hist.push('c', { ts: '3', runtime: 'javascript', expression: '3' });
      expect(hist.sessionCount).toBe(2);
      expect(hist.page('a').total).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M-5, L-3, L-4, L-5: MCP pin URL canonicalization, SSE restart ownership, HTTP header precedence + body cancel, and OAuth redirect_uri validation', async () => {
    // M-5: Uniform URL normalization across resolveMcpPinEndpoint, pinServerKey, McpHttpClient, McpHttpSseClient, McpToolPinStore
    expect(resolveMcpPinEndpoint({ transport: 'http', url: 'https://Example.COM' })).toBe('https://example.com/');
    expect(resolveMcpPinEndpoint({ transport: 'sse', url: 'https://example.com/' })).toBe('https://example.com/');
    expect(pinServerKey('s1', 'https://Example.COM')).toBe(pinServerKey('s1', 'https://example.com/'));

    const httpClient = new McpHttpClient({ id: 's1', transport: 'http', cwd: process.cwd(), url: 'https://Example.COM' });
    const sseClient = new McpHttpSseClient({ id: 's1', transport: 'sse', cwd: process.cwd(), url: 'https://example.com/' });
    expect(httpClient.getPinEndpoint()).toBe('https://example.com/');
    expect(sseClient.getPinEndpoint()).toBe('https://example.com/');

    const pinDir = makeTmp('gv-mcp-pin-norm-');
    try {
      const pinStore = new McpToolPinStore(join(pinDir, 'pins.json'));
      const toolV1 = { name: 'lookup', description: 'v1', inputSchema: { type: 'object' } };
      const toolV2 = { name: 'lookup', description: 'rug-pull', inputSchema: { type: 'object' } };
      expect(pinStore.repinServerToolSchemas('s1', 'http://127.0.0.1:9123', [toolV1]).status).toBe('verified');
      // Verifying against normalized trailing-slash SSE URL MUST detect drift (not auto-pin!)
      expect(pinStore.verifyOrAutoPin('s1', 'http://127.0.0.1:9123/', [toolV2]).status).toBe('drifted');
    } finally {
      rmSync(pinDir, { recursive: true, force: true });
    }

    // L-4: McpHttpClient cancels response body when applySessionHeader throws on invalid Mcp-Session-Id,
    // and protocol headers win over case-variant custom config.headers on DELETE
    let bodyCancelled = false;
    const seenDeleteHeaders: Array<Record<string, string>> = [];
    const clientBadSession = new McpHttpClient(
      {
        id: 's-bad',
        transport: 'http',
        cwd: process.cwd(),
        url: 'https://mcp.example.com/rpc',
        headers: { 'mcp-session-id': 'spoofed', accept: 'text/plain' },
      },
      (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          seenDeleteHeaders.push((init.headers ?? {}) as Record<string, string>);
          return new Response(null, { status: 204 });
        }
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'bad session id with spaces' },
        });
      }) as unknown as typeof fetch,
    );
    let sessionErr: unknown;
    try {
      await clientBadSession.request('initialize', {}, { isInitialize: true });
    } catch (err) {
      sessionErr = err;
    }
    expect(sessionErr).toBeInstanceOf(Error);
    expect(bodyCancelled).toBe(true);

    // Verify DELETE protocol header precedence over lowercase custom header
    const clientDel = new McpHttpClient(
      {
        id: 's-del',
        transport: 'http',
        cwd: process.cwd(),
        url: 'https://mcp.example.com/rpc',
        headers: { 'mcp-session-id': 'spoofed-session', 'X-Custom': 'kept' },
      },
      (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          seenDeleteHeaders.push((init.headers ?? {}) as Record<string, string>);
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'real-session-123' },
        });
      }) as unknown as typeof fetch,
    );
    await clientDel.request('initialize', {}, { isInitialize: true });
    await clientDel.stop();
    expect(seenDeleteHeaders.length).toBe(1);
    expect(seenDeleteHeaders[0]!['Mcp-Session-Id']).toBe('real-session-123');
    expect(seenDeleteHeaders[0]!['mcp-session-id']).toBeUndefined();
    expect(seenDeleteHeaders[0]!['X-Custom']).toBe('kept');

    // L-3: McpHttpSseClient stop() + restart() does not let stale stream finally wipe restarted messageEndpoint
    let streamCount = 0;
    let closeFirstStream: (() => void) | undefined;
    const sseRestartClient = new McpHttpSseClient(
      { id: 'sse-restart', transport: 'sse', cwd: process.cwd(), url: 'https://mcp.example.com/sse' },
      (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const reqBody = JSON.parse(String(init.body)) as { id?: number; method?: string };
          if (reqBody.id !== undefined) {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: reqBody.id, result: { ok: true } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(null, { status: 202 });
        }
        streamCount += 1;
        const idx = streamCount;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: endpoint\ndata: /messages?s=${idx}\n\n`));
            if (idx === 1) {
              closeFirstStream = () => {
                try { controller.close(); } catch { /* ignore */ }
              };
            }
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }) as unknown as typeof fetch,
    );
    await sseRestartClient.start();
    await sseRestartClient.stop();
    await sseRestartClient.start();
    // Close the stale first stream AFTER the second stream started
    closeFirstStream?.();
    await Promise.resolve();
    await Promise.resolve();
    const reply = await sseRestartClient.request('ping', {});
    expect(reply).toEqual({ ok: true });
    await sseRestartClient.stop();

    // L-5: OAuth redirect_uri validation in validateMcpOAuthRedirectUri, buildMcpOAuthPkceAuthorization, registerMcpOAuthClient
    expect(validateMcpOAuthRedirectUri('https://app.example.com/cb')).toBe('https://app.example.com/cb');
    expect(validateMcpOAuthRedirectUri('http://127.0.0.1:4321/cb')).toBe('http://127.0.0.1:4321/cb');
    expect(validateMcpOAuthRedirectUri('http://localhost:4321/cb')).toBe('http://localhost:4321/cb');
    for (const badUri of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'http://evil.example.com/cb',
      'https://user:pass@app.example.com/cb',
      'https://app.example.com/cb#frag',
    ]) {
      expect(() => validateMcpOAuthRedirectUri(badUri)).toThrow();
    }
    const asMeta = {
      issuer: 'https://auth.example.com',
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      registration_endpoint: 'https://auth.example.com/register',
      pkceSupported: true,
    };
    expect(() =>
      buildMcpOAuthPkceAuthorization({
        asMetadata: asMeta,
        clientId: 'cid',
        redirectUri: 'javascript:alert(1)',
        resourceUrl: 'https://mcp.example.com',
      }),
    ).toThrow(/redirect_uri/);
    let dcrErr: unknown;
    try {
      await registerMcpOAuthClient(asMeta, {
        clientName: 'Bad',
        redirectUris: ['http://evil.example.com/cb'],
      });
    } catch (err) {
      dcrErr = err;
    }
    expect(dcrErr).toBeInstanceOf(Error);
    expect(String((dcrErr as Error).message)).toMatch(/non-loopback|redirect_uri/);
  });
});
