import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import { createMemoryModule } from './index.ts';

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_memory_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeFakeEmbeddingProvider(): EmbeddingProvider {
  return {
    id: 'fake-embed-v1',
    model: 'fake-model-v1',
    dimensions: 4,
    semanticRetrievalAvailable: true,
    async embedBatch(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
      return texts.map((t) => {
        const len = t.length || 1;
        return [len % 7, (len * 3) % 11, (len * 5) % 13, 1];
      });
    },
  };
}

describe('mod-memory RPC coverage', () => {
  test('memory.vectorStats, memory.reindex, and memory.usageStats accurately track indexing and temporal state', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createMemoryModule(db, {
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const emptyVec = await harness.call('memory.vectorStats', {});
      expect(isRecord(emptyVec)).toBe(true);
      if (isRecord(emptyVec)) {
        expect(emptyVec.totalRecords).toBe(0);
        expect(emptyVec.indexedCount).toBe(0);
        expect(emptyVec.awaitingReembed).toBe(0);
        expect(emptyVec.semanticRetrievalAvailable).toBe(true);
        expect(emptyVec.dims).toBe(4);
      }

      const emptyUsage = await harness.call('memory.usageStats', {});
      expect(emptyUsage).toEqual({
        total: 0,
        active: 0,
        expired: 0,
        stale: 0,
        contradicted: 0,
        totalInjected: 0,
        totalAssessed: 0,
        totalReferenced: 0,
      });

      await harness.call('memory.save', {
        scope: 'global',
        title: 'Deploy policy',
        content: 'Run full validation before release.',
      });
      await harness.call('memory.save', {
        scope: 'global',
        title: 'Expired note',
        content: 'Already expired note.',
        validUntil: Date.now() - 10_000,
      });

      // Clear vector index rows to simulate unindexed/stale records awaiting re-embed
      db.query('DELETE FROM mod_memory_vectors').run();

      const beforeReindex = await harness.call('memory.vectorStats', {});
      expect(isRecord(beforeReindex)).toBe(true);
      if (isRecord(beforeReindex)) {
        expect(beforeReindex.totalRecords).toBe(2);
        expect(beforeReindex.awaitingReembed).toBe(2);
      }

      const reindexed = await harness.call('memory.reindex', { limit: 10 });
      expect(isRecord(reindexed)).toBe(true);
      if (isRecord(reindexed)) {
        expect(reindexed.indexed).toBe(2);
        expect(typeof reindexed.spaceId).toBe('string');
      }

      const afterReindex = await harness.call('memory.vectorStats', {});
      expect(isRecord(afterReindex)).toBe(true);
      if (isRecord(afterReindex)) {
        expect(afterReindex.totalRecords).toBe(2);
        expect(afterReindex.indexedCount).toBe(2);
        expect(afterReindex.awaitingReembed).toBe(0);
      }

      // Calling reindex again when nothing is stale indexes 0 records
      const noopReindex = await harness.call('memory.reindex', {});
      expect(isRecord(noopReindex) && noopReindex.indexed).toBe(0);

      const usage = await harness.call('memory.usageStats', {});
      expect(isRecord(usage)).toBe(true);
      if (isRecord(usage)) {
        expect(usage.total).toBe(2);
        expect(usage.active).toBe(1);
        expect(usage.expired).toBe(1);
      }

      // Rejects invalid reindex limit
      await expect(harness.call('memory.reindex', { limit: 0 })).rejects.toThrow();
      await expect(harness.call('memory.reindex', { limit: 2001 })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
