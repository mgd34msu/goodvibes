/**
 * Regression proofs for:
 * 1. Lazy per-project attachNativeFleetSource with historical ended contracts
 *    must not emit FLEET_NODE_STARTED / FLEET_NODE_FINISHED bursts, and
 *    PushService.attachCompletionSource must suppress child-worker notifications
 *    while still pushing for top-level contracts/agents.
 * 2. Detached background work spawned inside PairingTokenManager.withNativeAuthority
 *    (e.g. parallel contract units launched after launchDurable) must serialize
 *    cleanly through nativeAuthorityTail instead of throwing PairingTokenStoreBusyError,
 *    and withNativeContinuation must share the same queue while true nested
 *    re-entrancy still fails closed.
 * 3. Subscription and API share one OpenAI model list/route and identical
 *    published capability-tier pricing/multimodal/reasoning facts.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { attachFleetEmitBridge, createProcessRegistry } from '../platform/src/platform/runtime/fleet/index.js';
import type { ContractView } from '../platform/src/platform/contract/types.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/manager.js';
import { PushService, PushSubscriptionStore, VapidManager, type FleetNotice, type FleetNoticeSource } from '../platform/src/platform/push/index.js';
import { LOCAL_OWNER_CREDENTIAL, PairingTokenManager } from '../platform/src/platform/pairing/pairing-token-store.js';
import { exitNativeAuthorityScope } from '../platform/src/platform/pairing/pairing-native-continuations.js';
import { factsFor, type RoutePlannerCatalog } from '../platform/src/platform/routing/route-planner.js';
import { getCatalogModelDefinitionsFrom, type CatalogModel } from '../platform/src/platform/providers/model-catalog.js';
import { OpenAIProvider } from '../platform/src/platform/providers/openai.js';
import { ProviderRegistry } from '../platform/src/platform/providers/registry.js';
import { ProviderCapabilityRegistry } from '../platform/src/platform/providers/capabilities.js';
import { CacheHitTracker } from '../platform/src/platform/providers/cache-strategy.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';

function makeAgentRecord(overrides: Partial<AgentRecord> & { id: string }): AgentRecord {
  const { id, ...rest } = overrides;
  return {
    id,
    task: 'test task',
    template: 'research',
    status: 'running',
    startedAt: 1_000,
    completedAt: undefined,
    elapsedMs: 0,
    toolCallCount: 0,
    executionMode: 'background',
    ...rest,
  } as AgentRecord;
}

function makeContractView(overrides: Partial<ContractView> & { id: string }): ContractView {
  const { id, ...rest } = overrides;
  return {
    id,
    ask: 'review codebase',
    status: 'passed',
    origin: 'tui',
    projectRoot: '/tmp/proj',
    sessionId: 'sess-1',
    ownerAgentId: `owner-${id}`,
    plannerAgentIds: [],
    createdAt: 1_000,
    statusChangedAt: 2_000,
    completedAt: 2_000,
    groups: [],
    units: [],
    criteria: [],
    checks: [],
    escalations: [],
    decisions: [],
    ...rest,
  } as unknown as ContractView;
}

describe('Fleet notification flood & child suppression', () => {
  test('attachNativeFleetSource seeds pre-existing historical terminal contracts without emitting FINISHED while still emitting live transitions', async () => {
    const runtimeBus = new RuntimeEventBus();
    let currentNow = 100_000;
    const tickHolder: { cb: (() => void) | null } = { cb: null };
    const registry = createProcessRegistry({
      agentManager: { list: () => [], cancel: () => false },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      runtimeBus,
      now: () => currentNow,
      timers: {
        setInterval: (cb: () => void) => {
          tickHolder.cb = cb;
          return 1;
        },
        clearInterval: () => { tickHolder.cb = null; },
      },
    });
    const fireTick = (): void => { tickHolder.cb?.(); };
    const fleetEvents: Array<{ type: string; nodeId: string }> = [];
    const detachBridge = attachFleetEmitBridge({ registry, bus: runtimeBus });
    const unsub = runtimeBus.onDomain('fleet', (env) => {
      fleetEvents.push({ type: env.type, nodeId: (env.payload as { nodeId: string }).nodeId });
    });

    // Initial boot snapshot seeds empty fleet.
    fireTick();
    expect(fleetEvents).toEqual([]);

    // Later (after idle period), a project attaches with 2 old ended contracts + 1 live agent.
    currentNow = 500_000;
    const oldPassed = makeContractView({ id: 'ctr-old-1', status: 'passed', createdAt: 10_000, completedAt: 12_000 });
    const oldFailed = makeContractView({ id: 'ctr-old-2', status: 'failed', createdAt: 20_000, completedAt: 25_000 });
    const liveAgents: AgentRecord[] = [makeAgentRecord({ id: 'live-agent-1', status: 'running', startedAt: 500_000 })];
    const contracts: ContractView[] = [oldPassed, oldFailed];

    const detachSource = registry.attachNativeFleetSource!({
      id: 'proj-spacegame',
      projectRoot: '/tmp/spacegame',
      agentManager: { list: () => [...liveAgents], cancel: () => false },
      contractRunner: { list: () => [...contracts], cancel: () => false },
    });

    // Tick after attach: historical contracts MUST NOT emit STARTED or FINISHED; live agent DOES emit STARTED.
    fireTick();
    await Promise.resolve();
    expect(fleetEvents).toEqual([{ type: 'FLEET_NODE_STARTED', nodeId: 'live-agent-1' }]);

    // Now the live agent finishes -> MUST emit FINISHED.
    currentNow = 505_000;
    liveAgents[0] = makeAgentRecord({ id: 'live-agent-1', status: 'completed', startedAt: 500_000, completedAt: 505_000 });
    fireTick();
    await Promise.resolve();
    expect(fleetEvents).toEqual([
      { type: 'FLEET_NODE_STARTED', nodeId: 'live-agent-1' },
      { type: 'FLEET_NODE_FINISHED', nodeId: 'live-agent-1' },
    ]);

    detachSource();
    unsub();
    detachBridge();
    registry.dispose();
  });

  test('PushService.attachCompletionSource notifies for top-level contract/agent but suppresses child workers with parentId', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-push-child-'));
    try {
      const delivered: Array<{ title: string; body: string }> = [];
      const pushService = new PushService({
        vapid: new VapidManager({
          getOrCreateDaemonSecret: async (_key, create) => ({
            reveal: () => create(),
          }) as unknown as Awaited<ReturnType<ConstructorParameters<typeof VapidManager>[0]['getOrCreateDaemonSecret']>>,
        }),
        store: new PushSubscriptionStore(join(dir, 'push-subscriptions.json')),
        transport: async () => ({ status: 201 }),
      });
      // Spy on announce through a test subscription listener by checking send path directly.
      const originalAnnounce = (pushService as unknown as {
        announce: (cat: string, meta: unknown, msg: { title: string; body: string }) => void;
      }).announce.bind(pushService);
      (pushService as unknown as {
        announce: (cat: string, meta: unknown, msg: { title: string; body: string }) => void;
      }).announce = (cat, meta, msg) => {
        delivered.push({ title: msg.title, body: msg.body });
        return originalAnnounce(cat, meta, msg);
      };

      let emit!: (notice: FleetNotice) => void;
      const source: FleetNoticeSource = {
        subscribe: (listener) => {
          emit = listener;
          return () => undefined;
        },
      };
      const detach = pushService.attachCompletionSource(source);

      // Child workers (unit, owner, planner) must NOT push.
      emit({ type: 'FLEET_NODE_FINISHED', nodeId: 'agent-u1', kind: 'agent', state: 'killed', label: 'Research agent (unit)', parentId: 'unit:ctr-1:u1' });
      emit({ type: 'FLEET_NODE_FINISHED', nodeId: 'agent-owner', kind: 'agent', state: 'failed', label: 'Coordinating agent (owner)', parentId: 'contract:ctr-1' });
      emit({ type: 'FLEET_NODE_FINISHED', nodeId: 'agent-plan', kind: 'agent', state: 'done', label: 'Planning agent (planner)', parentId: 'contract:ctr-1' });
      expect(delivered).toHaveLength(0);

      // Top-level contract and top-level standalone agent MUST push once.
      emit({ type: 'FLEET_NODE_FINISHED', nodeId: 'contract:ctr-1', kind: 'contract', state: 'done', label: 'contract ctr-1' });
      emit({ type: 'FLEET_NODE_FINISHED', nodeId: 'agent-standalone', kind: 'agent', state: 'done', label: 'Helper agent' });
      expect(delivered).toEqual([
        { title: 'Run completed', body: 'contract ctr-1 completed.' },
        { title: 'Run completed', body: 'Helper agent completed.' },
      ]);

      detach();
      pushService.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PairingNativeAuthority lock serialization', () => {
  test('parallel background tasks spawned inside withNativeAuthority serialize cleanly instead of self-deadlocking, while synchronous re-entrancy still fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-pairing-queue-'));
    try {
      const manager = new PairingTokenManager(join(dir, 'pairing-tokens.json'));
      const owner = manager.ensureLocalNativeOwner();
      expect(owner).not.toBeNull();

      // 1. True nested re-entrancy inside an active hold MUST fail closed immediately.
      await expect(
        manager.withNativeAuthority(LOCAL_OWNER_CREDENTIAL, owner!, async () => {
          await manager.withNativeAuthority(LOCAL_OWNER_CREDENTIAL, owner!, async () => 'nested');
        }),
      ).rejects.toThrow(/Pairing token authority is busy/);

      // 2. Background work spawned inside a hold (simulating launchDurable -> 4 parallel units)
      //    MUST serialize cleanly once the hold releases (and even immediately via exitNativeAuthorityScope).
      let backgroundPromises: Promise<string>[] = [];
      let releaseFirst!: () => void;
      const firstReady = new Promise<void>((resolve) => { releaseFirst = resolve; });

      await manager.withNativeAuthority(LOCAL_OWNER_CREDENTIAL, owner!, async () => {
        backgroundPromises = [1, 2, 3, 4].map((n) =>
          exitNativeAuthorityScope(async () => {
            await firstReady;
            return manager.withNativeAuthority(LOCAL_OWNER_CREDENTIAL, owner!, async (assertCurrent) => {
              await Promise.resolve();
              assertCurrent();
              return `unit-${n}`;
            });
          }),
        );
      });
      releaseFirst();

      const results = await Promise.all(backgroundPromises);
      expect(results).toEqual(['unit-1', 'unit-2', 'unit-3', 'unit-4']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Unified OpenAI subscription/API models and capability facts', () => {
  test('factsFor passes signInRoute=null to resolve published list prices even on subscription, and catalog detects MIME image modalities', () => {
    const seenSignInRoutes: Array<string | null | undefined> = [];
    const catalog: RoutePlannerCatalog = {
      listModels: () => [],
      getConfiguredProviderIds: () => ['openai'],
      getContextWindowForModel: () => 1_050_000,
      resolveModelPricing: (_modelRef, _providerId, signInRoute) => {
        seenSignInRoutes.push(signInRoute);
        return signInRoute === null
          ? { status: 'priced', source: 'catalog', rates: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 } }
          : { status: 'subscription' };
      },
    };

    const catalogRow: CatalogModel = {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      provider: 'OpenAI',
      providerId: 'openai',
      providerEnvVars: ['OPENAI_API_KEY'],
      pricing: { input: 2, output: 10, cacheRead: 0.1 },
      tier: 'paid',
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      inputModalities: ['text', 'image/jpeg', 'image/png'],
      outputModalities: ['text'],
      toolCalling: true,
    };
    const [def] = getCatalogModelDefinitionsFrom([catalogRow]);
    expect(def!.capabilities.multimodal).toBe(true);
    expect(def!.capabilities.reasoning).toBe(true);

    const facts = factsFor({ catalog }, def! as never);
    expect(seenSignInRoutes).toEqual([null]);
    expect(facts.price).toEqual({ input: 2, output: 10 });
    expect(facts.reasoning).toBe(true);
    expect(facts.inputModalities).toEqual(['text', 'image']);
  });

  test('OpenAIProvider uses one unified cache file (openai.json) and never filters models out of subscription via a separate list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-openai-unified-'));
    const originalFetch = globalThis.fetch;
    try {
      const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_unified' } })).toString('base64url');
      const fakeJwt = `hdr.${payload}.sig`;
      const cachePath = join(dir, 'openai.json');
      const subStore = {
        get: (provider: string) => provider === 'openai' ? {
          provider: 'openai',
          accessToken: { empty: false, reveal: () => fakeJwt },
          expiresAt: Date.now() + 3_600_000,
          tokenType: 'Bearer',
          scopes: ['openid'],
          authMode: 'oauth' as const,
          overrideAmbientApiKeys: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } : null,
        saveSubscription: () => undefined,
      };
      globalThis.fetch = (async () => new Response(JSON.stringify({
        models: [{ slug: 'gpt-6.2-sol', visibility: 'list' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

      const provider = new OpenAIProvider(['test', 'openai', 'key'].join('-'), undefined, cachePath, {
        subscriptionManager: subStore as never,
      });
      await provider.refreshModels(true);

      // Even for a model NOT in /codex/models, signInRoutes must still try subscription first.
      expect(provider.signInRoutes('gpt-6.2-astra')).toEqual(['subscription', 'api-key']);
      // Only one cache file (openai.json), never a split openai.subscription.json.
      expect(existsSync(cachePath)).toBe(true);
      expect(existsSync(join(dir, 'openai.subscription.json'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ProviderRegistry configured-model fallback preserves reasoning capability for gpt-6.2-sol before catalog load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-fallback-sol-'));
    try {
      const config = new ConfigManager({ homeDir: dir, workingDir: dir, surfaceRoot: 'tui' });
      config.setRuntimeOverride('provider.model', 'openai:gpt-6.2-sol');
      const registry = new ProviderRegistry({
        configManager: config,
        subscriptionManager: {
          get: () => null,
          getPending: () => null,
          saveSubscription: async () => { throw new Error('unused'); },
          resolveAccessToken: async () => null,
        },
        secretsManager: {
          has: async () => false,
          get: async () => null,
        } as unknown as ConstructorParameters<typeof ProviderRegistry>[0]['secretsManager'],
        serviceRegistry: {
          getAll: () => ({}),
        } as unknown as ConstructorParameters<typeof ProviderRegistry>[0]['serviceRegistry'],
        capabilityRegistry: new ProviderCapabilityRegistry(),
        cacheHitTracker: new CacheHitTracker(),
        favoritesStore: { load: async () => ({ pinned: [], history: [] }) },
        benchmarkStore: {
          getBenchmarks: () => undefined,
          getKnownBenchmarks: () => undefined,
          readBenchmarks: async () => undefined,
          getTopBenchmarkModelIds: () => [],
          benchmarksSettled: async () => undefined,
        },
      });
      const current = registry.getCurrentModel();
      expect(current.registryKey).toBe('openai:gpt-6.2-sol');
      expect(current.capabilities.reasoning).toBe(true);
      expect(current.reasoningEffort).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
