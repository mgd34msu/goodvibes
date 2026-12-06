// Proves: Limited-tier QuickJS-WASM plugins bridge registerProvider, registerVirtualModel, registerGatewayMethod, and registerChannelPlugin with fail-closed capability checks and prototype-pollution safety.
// Red when: Limited plugins cannot register/invoke bridged providers, virtual models, gateway methods, or channels, leak authToken/__proto__ across the VM boundary, or bypass tier/manifest capability refusals.
// Proves: Ed25519 plugin code-byte signing authenticates every JS/TS/MJS/CJS file under the plugin root and fails closed on tampered bytes, missing signed files, injected unsigned code files, or escaping symlinks.
// Red when: Ed25519 verification accepts modified code bytes, unsigned extra JS/TS files, missing signed files, or escaping symlinks, or fails to distinguish codeVerified on legacy manifest-only signatures.
// Proves: Codemode sanitizes __proto__ across all QuickJS callbacks, enforces output budgets on error/abort paths, caps in-flight outputs/images, GCs spill files by teardown and TTL, and gates models.classify/models.generateImages through PermissionManager.
// Red when: Codemode leaks __proto__ into host objects, skips output budgets on error/abort, allows unbounded console/image buffers, leaks spill files, or lets models.classify/generateImages bypass the tool permission gate.

import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLimitedPluginInSandbox } from '../platform/src/platform/plugins/sandbox-worker.js';
import { createPluginAPI, PluginTierRefusalError, type PluginAPIContext } from '../platform/src/platform/plugins/api.js';
import { resolvePluginGrant } from '../platform/src/platform/runtime/plugins/manifest.js';
import {
  PluginTrustStore,
  computePluginCodeDigests,
  signPluginManifest,
  validatePluginSignature,
} from '../platform/src/platform/runtime/plugins/trust.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { prepareConfiguredProjectContext } from '../platform/src/platform/knowledge/project-planning/configured-project.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { ChannelPluginRegistry } from '../platform/src/platform/channels/plugin-registry.js';
import type { ProviderRegistry } from '../platform/src/platform/providers/registry.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { HookDispatcher } from '../platform/src/platform/hooks/dispatcher.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { PermissionManager, createPermissionConfigReader } from '../platform/src/platform/permissions/manager.js';
import { PolicyRuntimeState } from '../platform/src/platform/runtime/permissions/policy-runtime.js';
import { SessionTree, readSessionTreeEntry } from '../platform/src/platform/sessions/session-tree.js';
import {
  CODEMODE_CLASSIFY_TOOL_NAME,
  CODEMODE_GENERATE_IMAGES_TOOL_NAME,
  CODEMODE_MAX_IMAGES,
  cleanupCodemodeSpillFiles,
  createCodemodeTool,
  executeCodemodeScript,
  getTrackedCodemodeSpillCount,
  reapStaleCodemodeSpillFiles,
} from '../platform/src/platform/tools/codemode/index.js';
import { installJudgmentPort } from '@goodvibes/engine/errors';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import { configureDecisionModelPolicy, withDecisionModelPolicy } from '../platform/src/platform/runtime/decision-policy.js';
import { forgetGateReadings, gateReadingAnswers } from './_helpers/gate-readings.ts';
import { seedBenchmarkCache } from './_helpers/benchmark-cache.ts';

async function buildPluginApiHarness(
  scratchDir: string,
  pluginName: string,
  capabilities: readonly string[],
  tier: 'untrusted' | 'limited' | 'trusted',
): Promise<{
  readonly api: ReturnType<typeof createPluginAPI>;
  readonly providerRegistry: ProviderRegistry;
  readonly gatewayMethods: GatewayMethodCatalog;
  readonly channelRegistry: ChannelPluginRegistry;
  readonly routeStates: Map<string, unknown>;
  readonly cleanup: Array<() => void | Promise<void>>;
}> {
  seedBenchmarkCache(scratchDir, 'goodvibes-test');
  const configManager = new ConfigManager({
    configDir: join(scratchDir, 'config'),
    workingDir: scratchDir,
    homeDir: scratchDir,
    surfaceRoot: 'goodvibes-test',
    ownsDaemonTier: true,
  });
  await prepareConfiguredProjectContext(configManager, scratchDir, undefined, { activate: true });
  const runtimeOpts = {
    configManager,
    runtimeBus: new RuntimeEventBus(),
    runtimeStore: createRuntimeStore(),
    surfaceRoot: 'goodvibes-test',
    workingDir: scratchDir,
    homeDirectory: scratchDir,
  };
  const services = composeRuntimeServices({
    surface: 'daemon',
    roots: runtimeOpts,
    hostSeams: runtimeOpts,
    memoryStore: 'home',
    workspaceTrust: 'surface',
    permissionHost: {},
  });
  const providerRegistry = services.providerRegistry;
  const gatewayMethods = new GatewayMethodCatalog();
  const channelRegistry = new ChannelPluginRegistry();
  const routeStates = new Map<string, unknown>();
  const cleanup: Array<() => void | Promise<void>> = [() => services.close()];
  const grant = resolvePluginGrant(
    pluginName,
    { version: '1.0.0', description: 'Wave 5A test plugin', capabilities: [...capabilities] },
    tier,
  );
  const ctx: PluginAPIContext = {
    pluginName,
    runtimeBus: runtimeOpts.runtimeBus,
    commandRegistry: { register: () => {}, unregister: () => {} } as unknown as PluginAPIContext['commandRegistry'],
    providerRegistry,
    toolRegistry: new ToolRegistry(),
    gatewayMethods,
    channelRegistry,
    channelDeliveryRouter: {} as PluginAPIContext['channelDeliveryRouter'],
    memoryEmbeddingRegistry: {} as PluginAPIContext['memoryEmbeddingRegistry'],
    voiceProviderRegistry: {} as PluginAPIContext['voiceProviderRegistry'],
    mediaProviderRegistry: {} as PluginAPIContext['mediaProviderRegistry'],
    webSearchProviderRegistry: {} as PluginAPIContext['webSearchProviderRegistry'],
    resolveConversation: () => ({
      getRouteState: (routerId: string) => routeStates.get(routerId),
      recordRouteState: (routerId: string, state: unknown) => {
        routeStates.set(routerId, state);
      },
    }),
    pluginConfig: {},
    cleanup,
    grant,
  };
  return {
    api: createPluginAPI(ctx),
    providerRegistry,
    gatewayMethods,
    channelRegistry,
    routeStates,
    cleanup,
  };
}

describe('Wave 5A.1: limited-tier QuickJS-WASM plugin bridge parity', () => {
  test('bridges registerProvider, registerVirtualModel, registerGatewayMethod, and registerChannelPlugin with capability checks and __proto__ isolation', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-plugin-'));
    try {
      const fullEntry = join(rootDir, 'full-plugin.ts');
      writeFileSync(
        fullEntry,
        `
        export async function init(api: Record<string, (...args: unknown[]) => unknown>) {
          await (api['registerProvider'] as (name: string, cfg: Record<string, unknown>) => Promise<void>)('sandbox-llm', {
            baseURL: 'https://example.invalid/v1',
            models: ['mini-1'],
            displayName: 'Sandbox LLM',
            contextWindow: 32768,
          });

          (api['registerVirtualModel'] as (def: Record<string, unknown>) => () => void)({
            id: 'smart-router',
            displayName: 'Smart Router',
            route: (ctx: { turnNumber: number; setRouteState: (s: Record<string, unknown>) => void; availableModels: () => unknown[] }) => {
              const count = ctx.availableModels().length;
              ctx.setRouteState({ routedTurn: ctx.turnNumber, seenModels: count });
              return {
                provider: 'sandbox-llm',
                model: 'mini-1',
                reason: 'routed-from-quickjs',
              };
            },
          });

          (api['registerGatewayMethod'] as (desc: Record<string, unknown>, fn: (inv: Record<string, unknown>) => unknown) => void)(
            {
              id: 'echo',
              title: 'Echo Method',
              description: 'Echoes sanitized request payload',
              category: 'plugin',
              access: 'authenticated',
              transport: ['internal'],
              scopes: ['read'],
            },
            (inv) => {
              const ctx = inv['context'] as Record<string, unknown>;
              const polluted = JSON.parse('{"__proto__":{"polluted":true},"ok":true}');
              return {
                echoed: inv['body'],
                principal: ctx['principalId'],
                leakedAuthToken: 'authToken' in ctx,
                nested: polluted,
              };
            },
          );

          (api['registerChannelPlugin'] as (plugin: Record<string, unknown>) => void)({
            id: 'sandbox-chan',
            surface: 'custom-webhook',
            displayName: 'Sandbox Webhook',
            capabilities: ['inbound'],
            webhookPath: '/hooks/sandbox',
            handleInbound: (req: { method: string; body: string }) => ({
              status: 202,
              headers: { 'x-sandbox': 'ok' },
              body: JSON.stringify({ method: req.method, body: req.body }),
            }),
            getStatus: () => ({
              surface: 'custom-webhook',
              state: 'healthy',
              ok: true,
            }),
          });
        }
        `,
        'utf-8',
      );

      // 1. Authorized limited-tier plugin with register.provider succeeds across all 4 surfaces
      const granted = await buildPluginApiHarness(rootDir, 'wave5a-ok', ['register.provider'], 'limited');
      const sandbox = await loadLimitedPluginInSandbox(fullEntry, rootDir);
      try {
        await sandbox.entry.init(granted.api);

        // Provider registered
        expect(granted.providerRegistry.has('sandbox-llm')).toBe(true);
        const registeredModel = granted.providerRegistry.listModels().find((m) => m.registryKey === 'sandbox-llm:mini-1');
        expect(registeredModel?.displayName).toBe('Sandbox LLM');

        // Virtual model executes inside QuickJS and persists branch routeState
        const virtualProvider = granted.providerRegistry.getRegistered('virtual') as {
          prepareRoute?: (input: { modelId: string; messages: Array<{ role: string; content: string }> }) => Promise<{
            provider: { name: string };
            model: { id: string };
          }>;
        };
        expect(typeof virtualProvider.prepareRoute).toBe('function');
        const prepared = await virtualProvider.prepareRoute!({
          modelId: 'smart-router',
          messages: [{ role: 'user', content: 'hello from test' }],
        });
        expect(prepared.provider.name).toBe('sandbox-llm');
        expect(prepared.model.id).toBe('mini-1');
        expect((granted.routeStates.get('smart-router') as Record<string, unknown>)['routedTurn']).toBe(1);

        // Gateway method runs inside QuickJS, never sees authToken, and strips __proto__
        const gwResult = (await granted.gatewayMethods.invoke('plugin.wave5a-ok.echo', {
          body: { message: 'ping' },
          context: {
            principalId: 'owner-1',
            authToken: 'must-never-enter-vm',
          },
        })) as Record<string, unknown>;
        expect(gwResult['echoed']).toEqual({ message: 'ping' });
        expect(gwResult['principal']).toBe('owner-1');
        expect(gwResult['leakedAuthToken']).toBe(false);
        const nested = gwResult['nested'] as Record<string, unknown>;
        expect(nested['ok']).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(nested, '__proto__')).toBe(false);
        expect((Object.assign({}, nested) as Record<string, unknown>)['polluted']).toBeUndefined();
        expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();

        // Channel plugin runs handleInbound + getStatus inside QuickJS
        const chan = granted.channelRegistry.get('sandbox-chan');
        expect(chan).toBeDefined();
        expect(chan?.webhookPath).toBe('/hooks/sandbox');
        const inboundResp = await chan!.handleInbound!(
          new Request('http://localhost/hooks/sandbox', { method: 'POST', body: 'hello-webhook' }),
        );
        expect(inboundResp.status).toBe(202);
        expect(inboundResp.headers.get('x-sandbox')).toBe('ok');
        expect(await inboundResp.json()).toEqual({ method: 'POST', body: 'hello-webhook' });
        const status = await chan!.getStatus!();
        expect((status as unknown as Record<string, unknown>)['state']).toBe('healthy');
      } finally {
        for (const fn of [...granted.cleanup].reverse()) await fn();
        sandbox.dispose();
      }
      expect(granted.providerRegistry.has('sandbox-llm')).toBe(false);
      expect(granted.channelRegistry.get('sandbox-chan')).toBeNull();

      // 2. Unauthorized cases fail closed:
      // 2a. Limited plugin WITHOUT declared register.provider is refused registerProvider & registerVirtualModel
      const noProvEntry = join(rootDir, 'no-provider-cap.ts');
      writeFileSync(
        noProvEntry,
        `
        export async function init(api: Record<string, (...args: unknown[]) => unknown>) {
          await (api['registerProvider'] as (name: string, cfg: Record<string, unknown>) => Promise<void>)('denied-llm', {
            baseURL: 'https://example.invalid/v1',
            models: ['m1'],
          });
        }
        `,
        'utf-8',
      );
      const missingCap = await buildPluginApiHarness(rootDir, 'wave5a-nocap', [], 'limited');
      const noCapVm = await loadLimitedPluginInSandbox(noProvEntry, rootDir);
      try {
        await expect(noCapVm.entry.init(missingCap.api)).rejects.toThrow(/without declaring 'register\.provider'/);
      } finally {
        for (const fn of [...missingCap.cleanup].reverse()) await fn();
        noCapVm.dispose();
      }

      // 2b. Untrusted plugin is refused registerProvider, registerVirtualModel, registerGatewayMethod, and registerChannelPlugin with PluginTierRefusalError
      const untrustedChecks: Array<{ readonly file: string; readonly code: string }> = [
        {
          file: 'untrusted-provider.js',
          code: `export async function init(api) { await api.registerProvider('p1', { baseURL: 'https://example.invalid/v1', models: ['m1'] }); }`,
        },
        {
          file: 'untrusted-vmodel.js',
          code: `export function init(api) { api.registerVirtualModel({ id: 'vm1', route: () => ({ provider: 'a', model: 'b' }) }); }`,
        },
        {
          file: 'untrusted-gw.js',
          code: `export function init(api) { api.registerGatewayMethod({ id: 'g1', title: 'g1', description: 'd', category: 'plugin', access: 'authenticated', transport: ['internal'], scopes: [] }, () => ({})); }`,
        },
        {
          file: 'untrusted-chan.js',
          code: `export function init(api) { api.registerChannelPlugin({ id: 'c1', surface: 'custom', displayName: 'C1', capabilities: [] }); }`,
        },
      ];

      for (const check of untrustedChecks) {
        const entryPath = join(rootDir, check.file);
        writeFileSync(entryPath, check.code, 'utf-8');
        const harness = await buildPluginApiHarness(rootDir, 'wave5a-untrusted', ['register.provider'], 'untrusted');
        const vm = await loadLimitedPluginInSandbox(entryPath, rootDir);
        try {
          let caught: unknown;
          try {
            await vm.entry.init(harness.api);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(PluginTierRefusalError);
        } finally {
          for (const fn of [...harness.cleanup].reverse()) await fn();
          vm.dispose();
        }
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 5A.2: Ed25519 plugin code-byte signing and verification', () => {
  test('signs and verifies all JS/TS/MJS/CJS code bytes and fails closed on tampering, missing files, unsigned extra files, and escaping symlinks', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-sign-'));
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const pluginDir = join(rootDir, 'signed-plugin');
      const outsideFile = join(rootDir, 'outside-secret.js');
      mkdirSync(join(pluginDir, 'lib'), { recursive: true });
      writeFileSync(outsideFile, 'export const leaked = true;\n', 'utf-8');

      const indexCode = `import { helper } from './lib/helper.mjs';\nexport function init() { return helper(); }\n`;
      const helperCode = `export function helper() { return 'ok'; }\n`;
      writeFileSync(join(pluginDir, 'index.ts'), indexCode, 'utf-8');
      writeFileSync(join(pluginDir, 'lib', 'helper.mjs'), helperCode, 'utf-8');
      writeFileSync(join(pluginDir, 'README.md'), '# Non-code doc\n', 'utf-8');

      const baseManifest = {
        name: 'signed-demo',
        version: '1.0.0',
        description: 'Signed code bundle',
        main: 'index.ts',
        capabilities: ['register.tool'],
      };

      // Sign code bundle
      const signed = signPluginManifest(baseManifest, privateKey, { pluginDir });
      expect(Object.keys(signed.codeDigests ?? {})).toEqual(['index.ts', 'lib/helper.mjs']);
      expect(signed.codeDigests?.['index.ts']).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(signed.codeDigests?.['lib/helper.mjs']).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(computePluginCodeDigests(pluginDir, { main: 'index.ts' })).toEqual(signed.codeDigests!);

      // Intact plugin passes with codeVerified: true
      const okResult = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(okResult.valid).toBe(true);
      expect(okResult.codeVerified).toBe(true);
      expect(okResult.fingerprint).toBe(signed.signature.slice(0, 16));

      // PluginTrustStore.trustSigned records codeVerified: true when intact
      const store = new PluginTrustStore();
      const trusted = store.trustSigned('signed-demo', signed, publicKey, {
        boundDir: pluginDir,
        contentDigest: 'digest-1',
      });
      expect(trusted.ok).toBe(true);
      if (trusted.ok) {
        expect(trusted.record.codeVerified).toBe(true);
      }

      // Signed code bundle WITHOUT pluginDir fails closed
      const noDirResult = validatePluginSignature(signed, publicKey);
      expect(noDirResult.valid).toBe(false);
      expect(noDirResult.codeVerified).toBe(false);
      expect(noDirResult.reason).toMatch(/no plugin directory/i);

      // Tampering a single byte in a local module fails closed
      writeFileSync(join(pluginDir, 'lib', 'helper.mjs'), `${helperCode}// tampered\n`, 'utf-8');
      const tamperedResult = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(tamperedResult.valid).toBe(false);
      expect(tamperedResult.codeVerified).toBe(false);
      expect(tamperedResult.reason).toMatch(/digest mismatch.*lib\/helper\.mjs/i);
      writeFileSync(join(pluginDir, 'lib', 'helper.mjs'), helperCode, 'utf-8');

      // Injecting an unexpected unsigned .js file fails closed
      const extraJs = join(pluginDir, 'injected.js');
      writeFileSync(extraJs, 'export const evil = 1;\n', 'utf-8');
      const extraJsResult = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(extraJsResult.valid).toBe(false);
      expect(extraJsResult.codeVerified).toBe(false);
      expect(extraJsResult.reason).toMatch(/unexpected unsigned.*injected\.js/i);
      rmSync(extraJs);

      // Deleting a signed code file fails closed
      rmSync(join(pluginDir, 'lib', 'helper.mjs'));
      const missingResult = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(missingResult.valid).toBe(false);
      expect(missingResult.codeVerified).toBe(false);
      expect(missingResult.reason).toMatch(/missing.*lib\/helper\.mjs/i);
      writeFileSync(join(pluginDir, 'lib', 'helper.mjs'), helperCode, 'utf-8');

      // Adding a symlink escaping pluginDir fails closed
      const escapeLink = join(pluginDir, 'escape.js');
      symlinkSync(outsideFile, escapeLink);
      const escapeResult = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(escapeResult.valid).toBe(false);
      expect(escapeResult.codeVerified).toBe(false);
      expect(escapeResult.reason).toMatch(/escapes plugin root/i);
      rmSync(escapeLink);

      // Legacy manifest-only signature (no codeDigests): surfaces codeVerified: false by default, rejected when requireCodeDigests: true
      const legacySigned = signPluginManifest(baseManifest, privateKey);
      expect(legacySigned.codeDigests).toBeUndefined();
      const legacyOk = validatePluginSignature(legacySigned, publicKey, { pluginDir });
      expect(legacyOk.valid).toBe(true);
      expect(legacyOk.codeVerified).toBe(false);
      const legacyStrict = validatePluginSignature(legacySigned, publicKey, {
        pluginDir,
        requireCodeDigests: true,
      });
      expect(legacyStrict.valid).toBe(false);
      expect(legacyStrict.codeVerified).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 5A.3: codemode hardening (__proto__, error/abort budgets, caps, spill GC, and permission-gated models)', () => {
  test('sanitizes __proto__ payloads, applies output budgets on error/abort, caps buffers/images, GCs spill files, and gates models.classify/generateImages', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-codemode-'));
    try {
      // 1. __proto__ sanitization across callbacks (text, store, load, __invokeTool, classify, generateImages, return)
      const storedValues = new Map<string, unknown>();
      let invokedArgs: Record<string, unknown> | undefined;
      let generateOpts: Record<string, unknown> | undefined;

      const protoRes = await executeCodemodeScript(
        `
        const evil = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":42}');
        text(evil);
        store('k1', evil);
        const loaded = load('k1');
        await tools.echo(evil);
        const cls = await models.classify('bug report', ['bug', 'docs']);
        const imgs = await models.generateImages('sunset', evil);
        return { loaded, cls, imgs, evil };
        `,
        {
          catalog: [
            {
              name: 'echo',
              description: 'Echoes args',
              category: 'read',
              parameters: { type: 'object', properties: {} },
            },
          ],
          async invokeTool(_name, args) {
            invokedArgs = args;
            return { callId: 'c1', success: true, output: '{"ok":true}' };
          },
          storeValue: (k, v) => { storedValues.set(k, v); },
          loadValue: (k) => storedValues.get(k),
          listStoreKeys: () => [...storedValues.keys()],
          async classify() {
            return { label: 'bug' };
          },
          async generateImages(_prompt, opts) {
            generateOpts = opts;
            return [{ mediaType: 'image/png', data: 'AAAA' }];
          },
        },
        { timeoutMs: 10_000, maxMemoryMb: 64, maxOutputTokens: 4_000 },
      );

      expect(protoRes.success).toBe(true);
      expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(invokedArgs).toEqual({ safe: 42 });
      expect(Object.prototype.hasOwnProperty.call(invokedArgs, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(invokedArgs, 'constructor')).toBe(false);
      expect((Object.assign({}, invokedArgs) as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(generateOpts).toEqual({ safe: 42 });
      expect(Object.prototype.hasOwnProperty.call(generateOpts, '__proto__')).toBe(false);
      const storedObj = storedValues.get('k1') as Record<string, unknown>;
      expect(storedObj).toEqual({ safe: 42 });
      expect(Object.prototype.hasOwnProperty.call(storedObj, '__proto__')).toBe(false);

      // 2. Output budget on error AND abort paths + spill file GC (session teardown + TTL reaping)
      const spillDir = join(workDir, 'spills');
      mkdirSync(spillDir, { recursive: true });

      const errBudgetRes = await executeCodemodeScript(
        `
        for (let i = 0; i < 60; i++) {
          console.log('error-line-' + i + '-' + 'x'.repeat(80));
        }
        throw new Error('intentional-failure');
        `,
        {
          catalog: [],
          invokeTool: async () => ({ callId: 'x', success: true, output: '' }),
          storeValue: () => {},
          loadValue: () => undefined,
          listStoreKeys: () => [],
        },
        {
          timeoutMs: 10_000,
          maxMemoryMb: 64,
          maxOutputTokens: 500,
          spillDir,
          spillSessionKey: 'wave5a-session',
        },
      );
      expect(errBudgetRes.success).toBe(false);
      expect(errBudgetRes.error).toContain('intentional-failure');
      expect(errBudgetRes.output).toContain('codemode output truncated');
      expect(errBudgetRes.spilledToFile).toBeDefined();
      expect(existsSync(errBudgetRes.spilledToFile!)).toBe(true);

      const abortController = new AbortController();
      const abortBudgetRes = await executeCodemodeScript(
        `
        for (let i = 0; i < 60; i++) {
          text('abort-line-' + i + '-' + 'y'.repeat(80));
        }
        await tools.triggerAbort({});
        return 'unreachable';
        `,
        {
          catalog: [
            {
              name: 'triggerAbort',
              description: 'Triggers abort',
              category: 'read',
              parameters: { type: 'object', properties: {} },
            },
          ],
          invokeTool: async () => {
            abortController.abort(new Error('operator cancelled'));
            return new Promise(() => {});
          },
          storeValue: () => {},
          loadValue: () => undefined,
          listStoreKeys: () => [],
        },
        {
          timeoutMs: 10_000,
          maxMemoryMb: 64,
          maxOutputTokens: 500,
          executeOptions: { signal: abortController.signal },
          spillDir,
          spillSessionKey: 'wave5a-session',
        },
      );
      expect(abortBudgetRes.success).toBe(false);
      expect(abortBudgetRes.error).toContain('aborted');
      expect(abortBudgetRes.output).toContain('codemode output truncated');
      expect(abortBudgetRes.spilledToFile).toBeDefined();
      expect(existsSync(abortBudgetRes.spilledToFile!)).toBe(true);

      expect(getTrackedCodemodeSpillCount('wave5a-session')).toBe(2);
      const cleaned = cleanupCodemodeSpillFiles('wave5a-session');
      expect(cleaned).toBe(2);
      expect(getTrackedCodemodeSpillCount('wave5a-session')).toBe(0);
      expect(existsSync(errBudgetRes.spilledToFile!)).toBe(false);
      expect(existsSync(abortBudgetRes.spilledToFile!)).toBe(false);

      // TTL reaping deletes stale spill files and preserves fresh ones
      const stalePath = join(spillDir, 'goodvibes-codemode-stale-test.txt');
      const freshPath = join(spillDir, 'goodvibes-codemode-fresh-test.txt');
      writeFileSync(stalePath, 'old', 'utf-8');
      writeFileSync(freshPath, 'new', 'utf-8');
      const nowMs = Date.now();
      const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
      utimesSync(stalePath, twoHoursAgo, twoHoursAgo);
      const reapedCount = reapStaleCodemodeSpillFiles({ dir: spillDir, maxAgeMs: 60_000, nowMs });
      expect(reapedCount).toBe(1);
      expect(existsSync(stalePath)).toBe(false);
      expect(existsSync(freshPath)).toBe(true);

      // 3. In-flight caps on consoleLines & images prevent runaway host OOM
      const cappedRes = await executeCodemodeScript(
        `
        for (let i = 0; i < 2500; i++) {
          console.log('line-' + i);
        }
        for (let i = 0; i < 30; i++) {
          image('AAAA', 'image/png');
        }
        return 'done';
        `,
        {
          catalog: [],
          invokeTool: async () => ({ callId: 'x', success: true, output: '' }),
          storeValue: () => {},
          loadValue: () => undefined,
          listStoreKeys: () => [],
        },
        {
          timeoutMs: 10_000,
          maxMemoryMb: 64,
          maxOutputTokens: 32_000,
          spillDir,
          spillSessionKey: 'wave5a-cap',
        },
      );
      expect(cappedRes.success).toBe(true);
      expect(cappedRes.output).toContain('[codemode output buffer limit reached; additional output dropped]');
      expect(cappedRes.images.length).toBe(CODEMODE_MAX_IMAGES);
      cleanupCodemodeSpillFiles('wave5a-cap');

      // 4. Permission gate enforcement for models.classify and models.generateImages
      const cfgDir = join(workDir, 'cfg');
      mkdirSync(cfgDir, { recursive: true });
      const configManager = new ConfigManager({ configDir: cfgDir });
      const hookDispatcher = new HookDispatcher();
      const gateDecision = { allowClassify: false, allowImages: false };
      const observedPreTools: string[] = [];

      hookDispatcher.register('Pre:tool:*', {
        name: 'wave5a-gate-observer',
        type: 'callback',
        handler: (ev) => {
          const toolName = ev.specific;
          observedPreTools.push(toolName);
          if (toolName === CODEMODE_CLASSIFY_TOOL_NAME && !gateDecision.allowClassify) {
            return { ok: true, decision: 'deny', reason: 'classify denied by policy hook' };
          }
          if (toolName === CODEMODE_GENERATE_IMAGES_TOOL_NAME && !gateDecision.allowImages) {
            return { ok: true, decision: 'deny', reason: 'image generation denied by policy hook' };
          }
          return { ok: true };
        },
      });

      const permissionManager = new PermissionManager(
        async () => ({ approved: true }),
        createPermissionConfigReader(configManager),
        new PolicyRuntimeState(),
        hookDispatcher,
      );
      const registry = new ToolRegistry(permissionManager);
      let imageGeneratorCalls = 0;
      const codemodeTool = createCodemodeTool({
        registry,
        configManager,
        spillDir,
        spillSessionKey: 'wave5a-gated',
        generateImage: async (req) => {
          imageGeneratorCalls++;
          return {
            providerId: 'test-media',
            modelId: 'test-img',
            artifacts: [{ mimeType: 'image/png', dataBase64: Buffer.from(req.prompt).toString('base64'), metadata: {} }],
            metadata: {},
          };
        },
      });
      registry.register(codemodeTool);

      // Both internal helper tools are nestedOnly (never offered directly to the model)
      const modelDefs = registry.getModelToolDefinitions();
      expect(modelDefs.some((d) => d.name === CODEMODE_CLASSIFY_TOOL_NAME)).toBe(false);
      expect(modelDefs.some((d) => d.name === CODEMODE_GENERATE_IMAGES_TOOL_NAME)).toBe(false);

      // 4a. Denied by tool gate -> BOTH fail closed, generateImage never runs
      const deniedResult = await registry.execute(
        'cm-gate-deny',
        'codemode',
        {
          code: `
          let classifyErr = '';
          let imageErr = '';
          try { await models.classify('stack trace error', ['bug', 'docs']); } catch (e) { classifyErr = String(e); }
          try { await models.generateImages('a cat'); } catch (e) { imageErr = String(e); }
          return { classifyErr, imageErr };
          `,
        },
        { signal: new AbortController().signal },
      );
      expect(deniedResult.success).toBe(true);
      const deniedParsed = JSON.parse(deniedResult.output ?? '{}') as { classifyErr: string; imageErr: string };
      expect(deniedParsed.classifyErr).toContain('classify denied by policy hook');
      expect(deniedParsed.imageErr).toContain('image generation denied by policy hook');
      expect(imageGeneratorCalls).toBe(0);
      expect(observedPreTools).toContain(CODEMODE_CLASSIFY_TOOL_NAME);
      expect(observedPreTools).toContain(CODEMODE_GENERATE_IMAGES_TOOL_NAME);

      // 4b. Allowed by tool gate -> BOTH execute cleanly through the gate
      gateDecision.allowClassify = true;
      gateDecision.allowImages = true;
      const baseGateAnswer = gateReadingAnswers();
      const { port: testJudgmentPort } = fakePort((wireName, question, state) => {
        if (wireName === 'pick') {
          return choiceAnswer(question, '0', 0.96);
        }
        if (wireName.startsWith('fits_')) {
          return noulAnswer(0.96);
        }
        return baseGateAnswer(wireName, question, state);
      });
      const prevPort = installJudgmentPort(testJudgmentPort);
      const restorePolicy = configureDecisionModelPolicy(() => 'Hybrid', () => true);
      try {
        const allowedResult = await withDecisionModelPolicy(
          () => 'Hybrid',
          () => registry.execute(
            'cm-gate-allow',
            'codemode',
            {
              code: `
              const cls = await models.classify('TypeError crash in parser', ['bug', 'docs']);
              const imgs = await models.generateImages('a mountain');
              return { cls, imgCount: imgs.length, firstType: imgs[0]?.mediaType };
              `,
            },
            { signal: new AbortController().signal },
          ),
        );
        expect(allowedResult.error).toBeUndefined();
        expect(allowedResult.success).toBe(true);
        const allowedParsed = JSON.parse(allowedResult.output ?? '{}') as {
          cls: { label: string | null };
          imgCount: number;
          firstType: string;
        };
        expect(allowedParsed.cls.label).toBe('bug');
        expect(allowedParsed.imgCount).toBe(1);
        expect(allowedParsed.firstType).toBe('image/png');
        expect(imageGeneratorCalls).toBe(1);
      } finally {
        restorePolicy();
        installJudgmentPort(prevPort);
      }

      // 4c. Direct unadmitted execution without a permission owner fails closed
      const directResult = await codemodeTool.execute({
        code: `
        let cErr = '';
        let iErr = '';
        try { await models.classify('hi', ['a']); } catch (e) { cErr = String(e); }
        try { await models.generateImages('hi'); } catch (e) { iErr = String(e); }
        return { cErr, iErr };
        `,
      });
      expect(directResult.success).toBe(true);
      const directParsed = JSON.parse(directResult.output ?? '{}') as { cErr: string; iErr: string };
      expect(directParsed.cErr).toMatch(/not admitted through a tool permission owner/i);
      expect(directParsed.iErr).toMatch(/not admitted through a tool permission owner/i);
      expect(imageGeneratorCalls).toBe(1);
    } finally {
      cleanupCodemodeSpillFiles();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 5A audit regression proofs', () => {
  test('codemode timeout aborts in-flight nested tools via signalOverride', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-abort-'));
    const prevPort = installJudgmentPort(undefined);
    forgetGateReadings();
    try {
      const cfgDir = join(workDir, 'cfg');
      mkdirSync(cfgDir, { recursive: true });
      const configManager = new ConfigManager({ configDir: cfgDir });
      const permissionManager = new PermissionManager(
        async () => ({ approved: true }),
        createPermissionConfigReader(configManager),
        new PolicyRuntimeState(),
        new HookDispatcher(),
      );
      const registry = new ToolRegistry(permissionManager);

      let observedSignal: AbortSignal | undefined;
      let abortListenerFired = false;
      registry.register({
        definition: {
          name: 'hang_probe',
          description: 'Waits until its AbortSignal aborts',
          category: 'read',
          parameters: { type: 'object', properties: {} },
        },
        execute(_args, toolOpts) {
          observedSignal = toolOpts?.signal;
          return new Promise((resolve) => {
            const sig = toolOpts?.signal;
            if (!sig) return;
            if (sig.aborted) {
              abortListenerFired = true;
              resolve({ success: false, cancelled: true, error: 'aborted' });
              return;
            }
            sig.addEventListener('abort', () => {
              abortListenerFired = true;
              resolve({ success: false, cancelled: true, error: 'aborted' });
            }, { once: true });
          });
        },
      });

      const codemodeTool = createCodemodeTool({
        registry,
        configManager,
        spillDir: workDir,
        spillSessionKey: 'wave5a-abort-proof',
      });
      registry.register(codemodeTool);

      const outerAbort = new AbortController();
      const result = await registry.execute(
        'cm-timeout-abort',
        'codemode',
        {
          code: `await tools.hang_probe({}); return 'unreachable';`,
          timeout_ms: 1_000,
        },
        { signal: outerAbort.signal },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timeout/i);
      expect(outerAbort.signal.aborted).toBe(false);
      expect(observedSignal).toBeDefined();
      expect(observedSignal?.aborted).toBe(true);
      expect(abortListenerFired).toBe(true);
    } finally {
      installJudgmentPort(prevPort);
      forgetGateReadings();
      cleanupCodemodeSpillFiles('wave5a-abort-proof');
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('plugin code-byte signing covers .wasm/.json (excluding manifest.json) and normalizes sub/./entry', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-sign-ext-'));
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const pluginDir = join(rootDir, 'ext-plugin');
      mkdirSync(join(pluginDir, 'sub'), { recursive: true });
      mkdirSync(join(pluginDir, 'native'), { recursive: true });
      mkdirSync(join(pluginDir, 'data'), { recursive: true });
      mkdirSync(join(pluginDir, 'config'), { recursive: true });

      const entryBytes = 'export function init() { return "ok"; }\n';
      const wasmBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const jsonBytes = '{"allow":true}\n';
      const tomlBytes = 'mode = "strict"\n';

      writeFileSync(join(pluginDir, 'manifest.json'), '{"name":"ext-plugin","version":"1.0.0"}\n', 'utf-8');
      writeFileSync(join(pluginDir, 'sub', 'entry'), entryBytes, 'utf-8');
      writeFileSync(join(pluginDir, 'native', 'mod.wasm'), wasmBytes);
      writeFileSync(join(pluginDir, 'data', 'rules.json'), jsonBytes, 'utf-8');
      writeFileSync(join(pluginDir, 'config', 'opts.toml'), tomlBytes, 'utf-8');
      writeFileSync(join(pluginDir, 'README.md'), '# ignored doc\n', 'utf-8');

      const manifest = {
        name: 'ext-plugin',
        version: '1.0.0',
        description: 'Covers non-JS executables and normalized main',
        main: 'sub/./entry',
        capabilities: ['register.tool'],
      };

      const signed = signPluginManifest(manifest, privateKey, { pluginDir });
      expect(Object.keys(signed.codeDigests ?? {})).toEqual([
        'config/opts.toml',
        'data/rules.json',
        'native/mod.wasm',
        'sub/entry',
      ]);
      expect(signed.codeDigests?.['manifest.json']).toBeUndefined();

      // Writing signed manifest.json on disk still verifies because manifest.json is excluded from codeDigests
      writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify(signed, null, 2), 'utf-8');
      const ok = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(ok.valid).toBe(true);
      expect(ok.codeVerified).toBe(true);

      // Tampering .wasm fails closed
      writeFileSync(join(pluginDir, 'native', 'mod.wasm'), Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0xff]));
      const badWasm = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(badWasm.valid).toBe(false);
      expect(badWasm.reason).toMatch(/digest mismatch.*native\/mod\.wasm/i);
      writeFileSync(join(pluginDir, 'native', 'mod.wasm'), wasmBytes);

      // Tampering .json fails closed
      writeFileSync(join(pluginDir, 'data', 'rules.json'), '{"allow":false}\n', 'utf-8');
      const badJson = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(badJson.valid).toBe(false);
      expect(badJson.reason).toMatch(/digest mismatch.*data\/rules\.json/i);
      writeFileSync(join(pluginDir, 'data', 'rules.json'), jsonBytes, 'utf-8');

      // Tampering normalized main entry fails closed
      writeFileSync(join(pluginDir, 'sub', 'entry'), `${entryBytes}// tampered\n`, 'utf-8');
      const badMain = validatePluginSignature(signed, publicKey, { pluginDir });
      expect(badMain.valid).toBe(false);
      expect(badMain.reason).toMatch(/digest mismatch.*sub\/entry/i);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('sandbox handleInbound rejects >1 MB streamed body with 413 without unbounded buffering, unregister frees handles, and concurrent calls isolate pending promises', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gv-wave5a-sandbox-hardening-'));
    try {
      const entryPath = join(rootDir, 'hardening-plugin.ts');
      writeFileSync(
        entryPath,
        `
        export function init(api: Record<string, unknown>) {
          const regChannel = api['registerChannelPlugin'] as (plugin: Record<string, unknown>) => void;
          const regVm = api['registerVirtualModel'] as (def: Record<string, unknown>) => () => void;
          const regHook = api['registerHook'] as (pattern: string, def: Record<string, unknown>) => () => void;
          const regPanel = api['registerPanel'] as (def: Record<string, unknown>) => () => void;
          const onEvent = api['onEvent'] as (name: string, fn: (p: unknown) => void) => () => void;
          const regGw = api['registerGatewayMethod'] as (desc: Record<string, unknown>, fn: (inv: Record<string, unknown>) => unknown) => void;
          const ui = api['ui'] as { confirm: (prompt: string) => Promise<boolean> };

          regChannel({
            id: 'bounded-chan',
            surface: 'custom-webhook',
            displayName: 'Bounded Channel',
            capabilities: ['inbound'],
            webhookPath: '/hooks/bounded',
            handleInbound: (req: { body: string }) => ({ status: 200, body: String(req.body.length) }),
          });

          // Repeated register/unregister cycles across all 4 handle-retaining APIs
          for (let i = 0; i < 8; i++) {
            const unVm = regVm({
              id: 'ephemeral-vm-' + i,
              route: () => ({ provider: 'p', model: 'm' }),
            });
            unVm();
            unVm(); // idempotent second call

            const unHook = regHook('Post:tool:*', {
              name: 'ephemeral-hook-' + i,
              type: 'callback',
              handler: () => ({ ok: true }),
            });
            unHook();
            unHook();

            const unPanel = regPanel({
              id: 'ephemeral-panel-' + i,
              title: 'Panel ' + i,
              render: () => 'line',
            });
            unPanel();
            unPanel();

            const unEv = onEvent('runtime:ready', () => {});
            unEv();
            unEv();
          }

          regGw(
            {
              id: 'waitConfirm',
              title: 'Wait Confirm',
              description: 'Awaits a host confirm promise',
              category: 'plugin',
              access: 'authenticated',
              transport: ['internal'],
              scopes: [],
            },
            async () => {
              const ok = await ui.confirm('proceed?');
              return { confirmed: ok };
            },
          );

          regGw(
            {
              id: 'unsettled',
              title: 'Unsettled',
              description: 'Returns an unsettled promise',
              category: 'plugin',
              access: 'authenticated',
              transport: ['internal'],
              scopes: [],
            },
            () => new Promise(() => {}),
          );
        }
        `,
        'utf-8',
      );

      let resolveConfirm!: (value: boolean) => void;
      const confirmPromise = new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      });
      const hookDispatcher = new HookDispatcher();
      const panels = new Map<string, unknown>();

      const harness = await buildPluginApiHarness(
        rootDir,
        'wave5a-hardening',
        ['register.provider', 'register.hook', 'register.panel'],
        'limited',
      );
      const extendedGrant = resolvePluginGrant(
        'wave5a-hardening',
        { version: '1.0.0', description: 'Hardening test', capabilities: ['register.provider', 'register.hook', 'register.panel'] },
        'limited',
      );
      const fullApi = createPluginAPI({
        pluginName: 'wave5a-hardening',
        runtimeBus: new RuntimeEventBus(),
        commandRegistry: { register: () => {}, unregister: () => {} } as unknown as PluginAPIContext['commandRegistry'],
        providerRegistry: harness.providerRegistry,
        toolRegistry: new ToolRegistry(),
        gatewayMethods: harness.gatewayMethods,
        channelRegistry: harness.channelRegistry,
        channelDeliveryRouter: {} as PluginAPIContext['channelDeliveryRouter'],
        memoryEmbeddingRegistry: {} as PluginAPIContext['memoryEmbeddingRegistry'],
        voiceProviderRegistry: {} as PluginAPIContext['voiceProviderRegistry'],
        mediaProviderRegistry: {} as PluginAPIContext['mediaProviderRegistry'],
        webSearchProviderRegistry: {} as PluginAPIContext['webSearchProviderRegistry'],
        hookDispatcher,
        uiHost: {
          registerPanel: (panel) => {
            panels.set(panel.id, panel);
            return () => { panels.delete(panel.id); };
          },
          notify: () => {},
          setStatus: () => {},
          setWidget: () => {},
          select: async () => null,
          confirm: () => confirmPromise,
          input: async () => null,
        },
        pluginConfig: {},
        cleanup: harness.cleanup,
        grant: extendedGrant,
      });

      const sandbox = await loadLimitedPluginInSandbox(entryPath, rootDir);
      try {
        const baselineHandles = sandbox.getRetainedHandleCount();
        await sandbox.entry.init(fullApi);

        // Only 1 channel handle (`handleInbound`) + 2 gateway handles remain; all 32 register/unregister handles were freed
        expect(sandbox.getRetainedHandleCount()).toBe(baselineHandles + 3);
        expect(panels.size).toBe(0);

        const chan = harness.channelRegistry.get('bounded-chan');
        expect(chan?.handleInbound).toBeDefined();

        // 1. Oversized Content-Length header returns 413 immediately without reading req.body
        let headerStreamPulls = 0;
        const headerOnlyReq = new Request('http://localhost/hooks/bounded', {
          method: 'POST',
          headers: { 'content-length': String(2 * 1024 * 1024) },
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                headerStreamPulls++;
                controller.enqueue(new Uint8Array(16));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        });
        const headerResp = await chan!.handleInbound!(headerOnlyReq);
        expect(headerResp.status).toBe(413);
        expect(headerOnlyReq.bodyUsed).toBe(false);
        expect(headerStreamPulls).toBe(0);

        // 2. Oversized streamed body without Content-Length cancels reader as soon as >1 MB is exceeded
        let streamedPulls = 0;
        let streamCancelled = false;
        const chunk64k = new Uint8Array(64 * 1024);
        const hugeStreamReq = new Request('http://localhost/hooks/bounded', {
          method: 'POST',
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              streamedPulls++;
              if (streamedPulls > 100) {
                controller.close();
                return;
              }
              controller.enqueue(chunk64k);
            },
            cancel() {
              streamCancelled = true;
            },
          }),
        });
        const streamResp = await chan!.handleInbound!(hugeStreamReq);
        expect(streamResp.status).toBe(413);
        expect(streamCancelled).toBe(true);
        // 16 * 64 KiB = 1 MiB; chunk 17 pushes totalBytes over 1 MiB and cancels immediately
        expect(streamedPulls).toBeLessThanOrEqual(18);

        // 3. Per-call pending host promise tracking: concurrent Call A waiting on host confirm does NOT mask Call B's unsettled promise
        const callA = harness.gatewayMethods.invoke('plugin.wave5a-hardening.waitConfirm', {
          context: { principalId: 'owner' },
        });
        await expect(
          harness.gatewayMethods.invoke('plugin.wave5a-hardening.unsettled', {
            context: { principalId: 'owner' },
          }),
        ).rejects.toThrow(/unsettled Promise/i);
        resolveConfirm(true);
        expect(await callA).toEqual({ confirmed: true });
      } finally {
        for (const fn of [...harness.cleanup].reverse()) await fn();
        sandbox.dispose();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('codemode store rejects __proto__/constructor/prototype keys and SessionTree uses a null-prototype store', async () => {
    const tree = new SessionTree();
    // Simulate a hostile deserialized JSONL codemode_store entry with __proto__
    const hostileRaw = JSON.parse(
      '{"id":"e1","parentId":null,"timestamp":1,"type":"codemode_store","entries":{"__proto__":{"hidden":1},"constructor":{"bad":2},"safe":"ok"}}',
    ) as unknown;
    const parsedEntry = readSessionTreeEntry(hostileRaw);
    expect(parsedEntry).not.toBeNull();
    if (parsedEntry && parsedEntry.type === 'codemode_store') {
      tree.append({ type: 'codemode_store', entries: parsedEntry.entries });
    }

    const activeStore = tree.getActiveCodemodeStore();
    expect(Object.getPrototypeOf(activeStore)).toBeNull();
    expect(activeStore['safe']).toBe('ok');
    expect(activeStore['hidden']).toBeUndefined();
    expect(activeStore['__proto__']).toBeUndefined();
    expect(activeStore['constructor']).toBeUndefined();

    const scriptRes = await executeCodemodeScript(
      `
      let protoErr = '';
      let ctorErr = '';
      let prototypeErr = '';
      try { store('__proto__', { hidden: 1 }); } catch (e) { protoErr = String(e); }
      try { store('constructor', { bad: 1 }); } catch (e) { ctorErr = String(e); }
      try { store('prototype', { bad: 1 }); } catch (e) { prototypeErr = String(e); }
      return {
        protoErr,
        ctorErr,
        prototypeErr,
        loadedHidden: load('hidden'),
        loadedProto: load('__proto__'),
        loadedCtor: load('constructor'),
        loadedSafe: load('safe'),
        keys: listStoreKeys(),
      };
      `,
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'x', success: true, output: '' }),
        storeValue: (k, v) => {
          const patch = Object.create(null) as Record<string, unknown>;
          patch[k] = v;
          tree.append({ type: 'codemode_store', entries: patch });
        },
        loadValue: (k) => {
          const s = tree.getActiveCodemodeStore();
          return Object.hasOwn(s, k) ? s[k] : undefined;
        },
        listStoreKeys: () => Object.keys(tree.getActiveCodemodeStore()),
      },
      { timeoutMs: 10_000, maxMemoryMb: 64, maxOutputTokens: 4_000 },
    );

    expect(scriptRes.success).toBe(true);
    const out = JSON.parse(scriptRes.output) as {
      protoErr: string;
      ctorErr: string;
      prototypeErr: string;
      loadedHidden?: unknown;
      loadedProto?: unknown;
      loadedCtor?: unknown;
      loadedSafe: unknown;
      keys: string[];
    };
    expect(out.protoErr).toMatch(/not allowed/i);
    expect(out.ctorErr).toMatch(/not allowed/i);
    expect(out.prototypeErr).toMatch(/not allowed/i);
    expect(out.loadedHidden).toBeUndefined();
    expect(out.loadedProto).toBeUndefined();
    expect(out.loadedCtor).toBeUndefined();
    expect(out.loadedSafe).toBe('ok');
    expect(out.keys).toEqual(['safe']);
  });

  test('codemode fails fast on non-cloneable init/RPC payloads, sanitizes initialStore and symbols, and ignores post-interrupt store writes', async () => {
    // 1. Non-cloneable host RPC result (function on classify response) fails fast instead of hanging until timeout
    const badRpcRes = await executeCodemodeScript(
      `return await models.classify('pick one', ['a', 'b']);`,
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'c1', success: true, output: '' }),
        storeValue: () => {},
        loadValue: () => undefined,
        listStoreKeys: () => [],
        classify: async () => ({
          label: 'a',
          uncloneable: () => 'boom',
        } as unknown as { readonly label: string | null }),
      },
      { timeoutMs: 30_000, maxMemoryMb: 64, maxOutputTokens: 4_000 },
    );
    expect(badRpcRes.success).toBe(false);
    expect(badRpcRes.error).toMatch(/Failed to serialize host RPC result/i);
    expect(badRpcRes.error).not.toMatch(/exceeded timeout/i);

    // 2. Non-cloneable init payload (function inside catalog) fails fast instead of hanging until timeout
    const badInitRes = await executeCodemodeScript(
      `return 1;`,
      {
        catalog: [
          {
            name: 'broken',
            description: 'broken tool',
            category: 'test',
            parameters: { bad: () => 'not cloneable' } as unknown as Record<string, unknown>,
          },
        ],
        invokeTool: async () => ({ callId: 'c1', success: true, output: '' }),
        storeValue: () => {},
        loadValue: () => undefined,
        listStoreKeys: () => [],
      },
      { timeoutMs: 30_000, maxMemoryMb: 64, maxOutputTokens: 4_000 },
    );
    expect(badInitRes.success).toBe(false);
    expect(badInitRes.error).toMatch(/Failed to serialize codemode init payload/i);
    expect(badInitRes.error).not.toMatch(/exceeded timeout/i);

    // 3. initialStore containing non-cloneable functions/symbols is sanitized cleanly, while store(k, Symbol()) still throws
    const capturedToolArgs: Record<string, unknown>[] = [];
    const sanitizedStoreRes = await executeCodemodeScript(
      `
      let symErr = '';
      try { store('bad_sym', Symbol('x')); } catch (e) { symErr = String(e); }
      await tools.echo({ keep: 'yes', dropSym: Symbol('s') });
      return { loaded: load('dirty'), symErr };
      `,
      {
        catalog: [{ name: 'echo', description: 'echo', category: 'test', parameters: {} }],
        invokeTool: async (_name, args) => {
          capturedToolArgs.push(args);
          return { callId: 'c2', success: true, output: 'ok' };
        },
        storeValue: () => {},
        loadValue: (k) => (k === 'dirty' ? { ok: 1, fn: () => {}, sym: Symbol('s') } : undefined),
        listStoreKeys: () => ['dirty'],
      },
      { timeoutMs: 10_000, maxMemoryMb: 64, maxOutputTokens: 4_000 },
    );
    expect(sanitizedStoreRes.success).toBe(true);
    const parsedSanitized = JSON.parse(sanitizedStoreRes.output) as { loaded: Record<string, unknown>; symErr: string };
    expect(parsedSanitized.loaded).toEqual({ ok: 1 });
    expect(parsedSanitized.symErr).toMatch(/cannot store Symbol/i);
    expect(capturedToolArgs).toEqual([{ keep: 'yes' }]);

    // 4. Post-interrupt store writes are ignored once abort has been triggered
    const controller = new AbortController();
    const persisted = new Map<string, unknown>();
    const abortRes = await executeCodemodeScript(
      `
      store('before', 'kept');
      try {
        await tools.triggerAbort({});
      } finally {
        store('after', 'must_not_persist');
      }
      `,
      {
        catalog: [{ name: 'triggerAbort', description: 'trigger abort', category: 'test', parameters: {} }],
        invokeTool: async () => {
          controller.abort();
          return { callId: 'c3', success: true, output: 'aborted' };
        },
        storeValue: (k, v) => { persisted.set(k, v); },
        loadValue: (k) => persisted.get(k),
        listStoreKeys: () => [...persisted.keys()],
      },
      { timeoutMs: 10_000, maxMemoryMb: 64, maxOutputTokens: 4_000, executeOptions: { signal: controller.signal } },
    );
    expect(abortRes.success).toBe(false);
    expect(persisted.get('before')).toBe('kept');
    expect(persisted.has('after')).toBe(false);
  });
});
