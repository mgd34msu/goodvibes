// Proves: WebSearchService exact/semantic caching, tiered TTLs, provider failover, cluster peer sharing, and client delegation preserve untrusted-content tainting and never leak disabled sharing.
// Red when: A cached or peer-shared search bypasses the untrusted ledger, fails to respect day/week TTL caps or fresh bypass, drops provider failover, or broadcasts when shareWithPeers is false.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterEnvelope } from '../platform/src/platform/cluster/protocol-envelope.js';
import type { GroupTenant, GroupTenantHost } from '../platform/src/platform/cluster/group-tenants.js';
import { getProcessUntrustedContentLedger } from '../platform/src/platform/security/untrusted-content.js';
import {
  DEFAULT_WEB_SEARCH_CACHE_POLICY,
  WebSearchCache,
  WebSearchClusterCacheTenant,
  WebSearchProviderRegistry,
  WebSearchService,
  createDaemonWebSearchDelegate,
  effectiveSearchCacheWindow,
  normalizeSearchQuery,
  normalizeVector,
  type EmbeddedQueryVector,
  type WebSearchCacheEmbedder,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResponse,
} from '../platform/src/platform/web-search/index.js';

function createInMemoryTenantBus() {
  const nodes = new Map<string, { readonly tenants: Set<GroupTenant> }>();
  const sent: Array<{ readonly from: string; readonly type: string; readonly to?: string }> = [];

  function hostFor(selfNode: string): GroupTenantHost {
    const entry = { tenants: new Set<GroupTenant>() };
    nodes.set(selfNode, entry);
    return {
      selfNode,
      silenceMs: 30_000,
      register(tenant: GroupTenant) {
        entry.tenants.add(tenant);
        return () => { entry.tenants.delete(tenant); };
      },
      async send(type: string, body: Record<string, unknown>, to?: string) {
        sent.push({ from: selfNode, type, ...(to ? { to } : {}) });
        const envelope = {
          v: 1,
          type,
          group: 'test-group',
          node: selfNode,
          ts: Date.now(),
          seq: sent.length,
          keyGen: 1,
          body,
        } as unknown as ClusterEnvelope;
        for (const [peerId, peer] of nodes) {
          if (peerId === selfNode) continue;
          if (to && to !== peerId) continue;
          for (const tenant of peer.tenants) {
            if (tenant.types.includes(type)) {
              await tenant.handle(envelope, { nodeId: selfNode });
            }
          }
        }
      },
      isCurrentMember: (nodeId: string) => nodes.has(nodeId),
      lastHeardFrom: () => Date.now(),
      onMemberHeard: () => () => {},
    };
  }

  return { hostFor, sent };
}

function makeFakeProvider(
  id: string,
  handler: (request: WebSearchRequest) => Promise<WebSearchResponse['results']> | WebSearchResponse['results'],
  configured = true,
): WebSearchProvider {
  return {
    id,
    label: `Provider ${id}`,
    capabilities: ['search'],
    descriptor: () => ({
      id,
      label: `Provider ${id}`,
      capabilities: ['search'],
      requiresAuth: id !== 'duckduckgo',
      configured,
    }),
    async search(request) {
      const results = await handler(request);
      return { results, metadata: { provider: id } };
    },
  };
}

function makeRegistry(providers: readonly WebSearchProvider[], defaultProvider = 'auto'): WebSearchProviderRegistry {
  const registry = new WebSearchProviderRegistry(
    { env: {}, serviceRegistry: { get: () => null } },
    { defaultProvider: () => defaultProvider },
  );
  // Clear built-ins so only test providers run (zero network).
  for (const existing of registry.list()) registry.unregister(existing.id);
  for (const provider of providers) registry.register(provider, { replace: true });
  return registry;
}

describe('Web search cache, failover, and cluster peer sharing', () => {
  test('normalizes queries and applies tiered TTLs (1h general, 30m week exact-only, 10m day exact-only)', () => {
    expect(normalizeSearchQuery('  How   does SQLite WAL work??? ')).toBe('how does sqlite wal work');

    const general = effectiveSearchCacheWindow({ timeRange: 'any' }, DEFAULT_WEB_SEARCH_CACHE_POLICY);
    expect(general).toEqual({ ttlSeconds: 3600, allowSemantic: true });

    const week = effectiveSearchCacheWindow({ timeRange: 'week' }, DEFAULT_WEB_SEARCH_CACHE_POLICY);
    expect(week).toEqual({ ttlSeconds: 1800, allowSemantic: false });

    const day = effectiveSearchCacheWindow({ timeRange: 'day' }, DEFAULT_WEB_SEARCH_CACHE_POLICY);
    expect(day).toEqual({ ttlSeconds: 600, allowSemantic: false });
  });

  test('exact and semantic cache hits skip external provider, honor TTL/fresh/embeddingSpace, and taint untrusted ledger', async () => {
    let clockMs = 1_700_000_000_000;
    const dir = mkdtempSync(join(tmpdir(), 'gv-web-search-cache-'));
    const dbPath = join(dir, 'web-search-cache.sqlite');
    let currentSpace = 'ollama:embeddinggemma:4';
    const vectors: Record<string, number[]> = {
      'bun sqlite wal mode': [1, 0, 0, 0],
      'sqlite write ahead log in bun': [0.98, 0.19, 0, 0], // cosine ~0.98 >= 0.92
      'completely unrelated baking recipe': [0, 0, 0, 1],   // cosine 0.0
    };
    const embedder: WebSearchCacheEmbedder = {
      async embedQuery(text: string): Promise<EmbeddedQueryVector | null> {
        const raw = vectors[text];
        if (!raw) return null;
        const vec = normalizeVector(raw);
        return vec ? { embeddingSpace: currentSpace, vector: vec } : null;
      },
    };

    let providerCalls = 0;
    const provider = makeFakeProvider('brave', (req) => {
      providerCalls += 1;
      return [{
        rank: 1,
        url: 'https://bun.sh/docs/api/sqlite',
        title: `Bun SQLite Docs #${providerCalls}`,
        snippet: `Answer for ${req.query} (call ${providerCalls})`,
        type: 'organic',
        providerId: 'brave',
        metadata: {},
      }];
    });

    const cache = new WebSearchCache({ dbPath, embedder, now: () => clockMs });
    const service = new WebSearchService(makeRegistry([provider]), {}, { cache });

    try {
      // 1. Cold miss -> calls provider once
      const first = await service.search({ query: 'Bun SQLite WAL mode?', maxResults: 5 });
      expect(providerCalls).toBe(1);
      expect(first.metadata['cache']).toBeUndefined();

      // 2. Exact hit (normalized casing/punctuation) -> zero provider calls, still records untrusted ledger
      const ledgerBefore = getProcessUntrustedContentLedger().getPublicationRevision();
      const exact = await service.search({ query: '  bun   sqlite wal mode! ', maxResults: 5 });
      expect(providerCalls).toBe(1);
      expect((exact.metadata['cache'] as Record<string, unknown>)['match']).toBe('exact');
      expect((exact.metadata['cache'] as Record<string, unknown>)['source']).toBe('local');
      expect(getProcessUntrustedContentLedger().getPublicationRevision()).toBeGreaterThan(ledgerBefore);

      // 3. Semantic hit (cosine ~0.98 in same embeddingSpace) -> zero provider calls
      clockMs += 120_000;
      const semantic = await service.search({ query: 'SQLite write ahead log in Bun', maxResults: 5 });
      expect(providerCalls).toBe(1);
      const semMeta = semantic.metadata['cache'] as Record<string, unknown>;
      expect(semMeta['match']).toBe('semantic');
      expect(semMeta['ageSeconds']).toBe(120);
      expect(Number(semMeta['similarity'])).toBeGreaterThanOrEqual(0.92);

      // 4. Different embeddingSpace must NOT match old vectors
      currentSpace = 'openai:text-embedding-3-small:4';
      const spaceMiss = await service.search({ query: 'SQLite write ahead log in Bun', maxResults: 5 });
      expect(providerCalls).toBe(2);
      expect(spaceMiss.metadata['cache']).toBeUndefined();

      // 5. fresh: true bypasses cache and overwrites entry
      const refreshed = await service.search({ query: 'Bun SQLite WAL mode', maxResults: 5, fresh: true });
      expect(providerCalls).toBe(3);
      expect(refreshed.metadata['cache']).toBeUndefined();
      expect(refreshed.results[0]?.title).toBe('Bun SQLite Docs #3');

      // 6. Expiry past 1h forces fresh provider call
      clockMs += 3601_000;
      const expired = await service.search({ query: 'Bun SQLite WAL mode', maxResults: 5 });
      expect(providerCalls).toBe(4);
      expect(expired.metadata['cache']).toBeUndefined();

      // 7. MemoryGovernor trim('flush') clears all entries
      expect(cache.entryCount()).toBeGreaterThan(0);
      cache.trim('flush');
      expect(cache.entryCount()).toBe(0);
    } finally {
      cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('automatically fails over to next configured search provider when primary fails, while explicit providerId stays pinned', async () => {
    const failingPrimary = makeFakeProvider('brave', () => {
      throw new Error('429 Too Many Requests');
    });
    const healthyFallback = makeFakeProvider('tavily', () => [{
      rank: 1,
      url: 'https://docs.example.com/guide',
      title: 'Fallback Result',
      snippet: 'Served by Tavily after Brave 429',
      type: 'organic',
      providerId: 'tavily',
      metadata: {},
    }]);

    const service = new WebSearchService(
      makeRegistry([failingPrimary, healthyFallback], 'brave'),
      {},
      { fallbackProviders: () => ['tavily'] },
    );

    const autoRes = await service.search({ query: 'goodvibes failover check' });
    expect(autoRes.providerId).toBe('tavily');
    expect(autoRes.results[0]?.title).toBe('Fallback Result');
    expect(Array.isArray(autoRes.metadata['fallbackFrom'])).toBe(true);
    expect((autoRes.metadata['fallbackFrom'] as Array<{ providerId: string }>)[0]?.providerId).toBe('brave');

    // Explicit providerId must NOT silently swap vendors
    await expect(service.search({ query: 'goodvibes explicit', providerId: 'brave' })).rejects.toThrow('429 Too Many Requests');
  });

  test('cluster peer daemons share exact and semantic search cache hits over GroupTenantHost and honor shareWithPeers=false', async () => {
    const bus = createInMemoryTenantBus();
    const sharedSpace = 'ollama:embeddinggemma:4';
    const vecMap: Record<string, number[]> = {
      'typescript exactoptionalpropertytypes guide': [1, 0, 0, 0],
      'guide to exactoptionalpropertytypes in typescript': [0.99, 0.14, 0, 0],
    };
    const embedder: WebSearchCacheEmbedder = {
      async embedQuery(text) {
        const v = vecMap[text];
        if (!v) return null;
        const norm = normalizeVector(v);
        return norm ? { embeddingSpace: sharedSpace, vector: norm } : null;
      },
    };

    let nodeACalls = 0;
    let nodeBCalls = 0;
    const providerA = makeFakeProvider('brave', () => {
      nodeACalls += 1;
      return [{
        rank: 1,
        url: 'https://www.typescriptlang.org/tsconfig/#exactOptionalPropertyTypes',
        title: 'TSConfig exactOptionalPropertyTypes',
        snippet: 'Distinguishes missing optional properties from explicit undefined.',
        type: 'organic',
        providerId: 'brave',
        metadata: {},
      }];
    });
    const providerB = makeFakeProvider('brave', () => {
      nodeBCalls += 1;
      return [{
        rank: 1,
        url: 'https://www.typescriptlang.org/fallback',
        title: 'Node B Live Call',
        snippet: 'Should not be needed when peer hits.',
        type: 'organic',
        providerId: 'brave',
        metadata: {},
      }];
    });

    const cacheA = new WebSearchCache({ dbPath: ':memory:', embedder });
    const cacheB = new WebSearchCache({ dbPath: ':memory:', embedder });
    let shareEnabled = true;

    const tenantA = new WebSearchClusterCacheTenant(bus.hostFor('node-alpha'), cacheA, {
      isSharingEnabled: () => shareEnabled,
      waitMs: 100,
    });
    const tenantB = new WebSearchClusterCacheTenant(bus.hostFor('node-beta'), cacheB, {
      isSharingEnabled: () => shareEnabled,
      waitMs: 100,
    });
    tenantA.start();
    tenantB.start();

    const serviceA = new WebSearchService(makeRegistry([providerA]), {}, { cache: cacheA, peerLookup: tenantA });
    const serviceB = new WebSearchService(makeRegistry([providerB]), {}, {
      cache: cacheB,
      peerLookup: tenantB,
      cachePolicy: () => ({ ...DEFAULT_WEB_SEARCH_CACHE_POLICY, shareWithPeers: shareEnabled }),
    });

    try {
      // Node A populates its local cache via live search
      await serviceA.search({ query: 'TypeScript exactOptionalPropertyTypes guide', maxResults: 5 });
      expect(nodeACalls).toBe(1);
      expect(nodeBCalls).toBe(0);

      // Node B asks a semantically equivalent query -> pulls from Node A with ZERO external calls on Node B
      const ledgerBefore = getProcessUntrustedContentLedger().getPublicationRevision();
      const peerRes = await serviceB.search({ query: 'Guide to exactOptionalPropertyTypes in TypeScript', maxResults: 5 });
      expect(nodeBCalls).toBe(0);
      const cacheMeta = peerRes.metadata['cache'] as Record<string, unknown>;
      expect(cacheMeta['hit']).toBe(true);
      expect(cacheMeta['source']).toBe('peer');
      expect(cacheMeta['peerNodeId']).toBe('node-alpha');
      expect(cacheMeta['match']).toBe('semantic');
      expect(peerRes.results[0]?.title).toBe('TSConfig exactOptionalPropertyTypes');
      expect(getProcessUntrustedContentLedger().getPublicationRevision()).toBeGreaterThan(ledgerBefore);

      // Disabling shareWithPeers prevents cluster broadcasts on miss
      shareEnabled = false;
      const sentBefore = bus.sent.length;
      await serviceB.search({ query: 'brand new uncached query', maxResults: 5 });
      expect(nodeBCalls).toBe(1);
      expect(bus.sent.length).toBe(sentBefore);
    } finally {
      tenantA.close();
      tenantB.close();
      cacheA.close();
      cacheB.close();
    }
  });

  test('createDaemonWebSearchDelegate routes client searches to daemon when online and degrades locally when offline', async () => {
    let daemonCalls = 0;
    let localCalls = 0;
    let daemonOnline = true;

    const localProvider = makeFakeProvider('duckduckgo', () => {
      localCalls += 1;
      return [{
        rank: 1,
        url: 'https://local.example.com',
        title: 'Local Fallback',
        snippet: 'Ran locally when daemon was offline',
        type: 'organic',
        providerId: 'duckduckgo',
        metadata: {},
      }];
    });

    const delegate = createDaemonWebSearchDelegate({
      probe: () => ({ available: daemonOnline }),
      async invoke<T>(_methodId: string, input?: unknown): Promise<T> {
        daemonCalls += 1;
        const req = input as { query: string };
        return {
          providerId: 'brave',
          providerLabel: 'Brave Search',
          query: req.query,
          verbosity: 'snippets',
          results: [{
            rank: 1,
            url: 'https://daemon.example.com',
            title: 'Daemon Cached Result',
            snippet: 'Shared from daemon cache',
            type: 'organic',
            providerId: 'brave',
            metadata: {},
          }],
          metadata: { cache: { hit: true, match: 'exact', source: 'local', ageSeconds: 12 } },
        } as T;
      },
    });

    const clientService = new WebSearchService(makeRegistry([localProvider]), {}, { remoteSearch: delegate });

    // Online -> hits daemon, never runs local provider
    const viaDaemon = await clientService.search({ query: 'shared daemon query' });
    expect(daemonCalls).toBe(1);
    expect(localCalls).toBe(0);
    expect(viaDaemon.results[0]?.title).toBe('Daemon Cached Result');

    // Offline -> degrades cleanly to local provider
    daemonOnline = false;
    const viaLocal = await clientService.search({ query: 'offline query' });
    expect(daemonCalls).toBe(1);
    expect(localCalls).toBe(1);
    expect(viaLocal.results[0]?.title).toBe('Local Fallback');
  });
});
