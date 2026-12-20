import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import {
  MemoryStore,
  type ReplicatedMemoryEntry,
  type ReplicatedMemoryTombstone,
} from './index.ts';

function createCountingEmbeddingProvider(dims = 8): {
  readonly provider: EmbeddingProvider;
  readonly embeddedTexts: string[];
} {
  const embeddedTexts: string[] = [];
  const provider: EmbeddingProvider = {
    id: 'test-local-embedder',
    model: 'local-mini-v1',
    dimensions: dims,
    semanticRetrievalAvailable: true,
    embedBatch: async (texts: readonly string[]) => {
      for (const t of texts) embeddedTexts.push(t);
      return texts.map((t) => {
        const vec: number[] = [];
        for (let i = 0; i < dims; i += 1) {
          vec.push(((t.charCodeAt(i % Math.max(1, t.length)) + i) % 17) / 17);
        }
        return vec;
      });
    },
  };
  return { provider, embeddedTexts };
}

describe('WL-P5-D1-04: Monotonic-security CRDT Memory Replication', () => {
  test('exportReplicableMemories exports only global/project scopes, redacts export text, and never leaks private session memories', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db, {
        nodeId: 'node-alpha',
        getExtraSecrets: () => ['vault-secret-999'],
      });

      const globalRec = store.save({
        id: 'mem-global-1',
        scope: 'global',
        title: 'User prefers dark mode',
        content: 'Config stored under /home/alice/projects/app with vault-secret-999',
        tags: ['ui'],
        writtenBy: 'owner',
        provenance: ['device:laptop'],
      });
      const projRec = store.save({
        id: 'mem-proj-1',
        scope: 'project',
        scopeId: 'proj-42',
        title: 'Release script',
        content: 'Run bun run validate before tagging.',
        tags: ['release'],
        writtenBy: 'agent',
        provenance: ['session:s-1'],
      });
      const sessRec = store.save({
        id: 'mem-private-session',
        scope: 'session',
        scopeId: 'sess-secret',
        title: 'Private scratchpad',
        content: 'Never replicate this private session memory.',
        writtenBy: 'owner',
      });

      expect(globalRec.originNodeId).toBe('node-alpha');
      expect(globalRec.lamportRev).toBeGreaterThan(0);
      expect(projRec.lamportRev).toBeGreaterThan(globalRec.lamportRev!);
      expect(sessRec.lamportRev).toBe(0);

      // Delete the private session memory — MUST NOT emit a tombstone!
      expect(store.delete('mem-private-session')).toBe(true);

      const batch = store.exportReplicableMemories(0, {
        redactionContext: { homeDirectory: '/home/alice', userName: 'alice' },
      });
      expect(batch.entries.map((e) => e.id)).toEqual(['mem-global-1', 'mem-proj-1']);
      expect(batch.tombstones).toHaveLength(0);
      // redactExportText stripped home directory & username & vault secret before emit
      const exportedGlobal = batch.entries.find((e) => e.id === 'mem-global-1')!;
      expect(exportedGlobal.content).not.toContain('/home/alice');
      expect(exportedGlobal.content).not.toContain('vault-secret-999');
      expect('embedding' in exportedGlobal).toBe(false);

      // Refusing explicit session scope export fail-closed
      const badScopes: readonly ('global' | 'project')[] = ['session' as 'global'];
      expect(() => store.exportReplicableMemories(0, { scopes: badScopes })).toThrow(/forbidden/i);

      // Incremental export after deleting a global memory emits a CRDT tombstone
      expect(store.delete('mem-global-1')).toBe(true);
      const delta2 = store.exportReplicableMemories(batch.maxLamportRev);
      expect(delta2.entries).toHaveLength(0);
      expect(delta2.tombstones).toHaveLength(1);
      expect(delta2.tombstones[0]!.memoryId).toBe('mem-global-1');
      expect(delta2.tombstones[0]!.originNodeId).toBe('node-alpha');
    } finally {
      db.close();
    }
  });

  test('ingestReplicatedMemory blocks raw secrets, preserves written_by/provenance without owner promotion, resolves LWW & tombstones, and triggers local re-embedding', async () => {
    const db = new Database(':memory:');
    try {
      const { provider, embeddedTexts } = createCountingEmbeddingProvider(8);
      const store = new MemoryStore(db, {
        nodeId: 'node-beta',
        embeddingProvider: provider,
      });

      // 1. Secret-bearing replicated memory MUST be rejected fail-closed
      const syntheticApiKey = ['sk', 'ant', 'api03', '1234567890abcdef1234'].join('-');
      const syntheticPem = [['-----BEGIN', 'PRIVATE KEY-----'].join(' '), 'abc'].join('\n');

      await expect(
        store.ingestReplicatedMemory({
          id: 'mem-secret-1',
          scope: 'global',
          title: 'Key note',
          content: `Token is ${syntheticApiKey}`,
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-alpha',
          lamportRev: 1,
          updatedAt: 1_000,
        }),
      ).rejects.toThrow(/raw credential literal refused/i);

      await expect(
        store.ingestReplicatedMemory({
          id: 'mem-secret-2',
          scope: 'global',
          title: 'PEM note',
          content: syntheticPem,
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-alpha',
          lamportRev: 2,
          updatedAt: 1_000,
        }),
      ).rejects.toThrow(/raw credential literal refused/i);
      expect(store.get('mem-secret-1')).toBeUndefined();
      expect(store.get('mem-secret-2')).toBeUndefined();

      // 2. Non-owner provenance preservation: agent/peer/empty/spoofed owner MUST NEVER promote to 'owner'!
      const agentEntry: ReplicatedMemoryEntry = {
        id: 'mem-agent-1',
        scope: 'project',
        scopeId: 'proj-1',
        title: 'Test architecture',
        content: 'Use isolated test runner scripts/test.ts',
        tags: ['testing'],
        cls: 'procedure',
        confidence: 85,
        reviewState: 'fresh',
        provenance: ['agent:codex'],
        writtenBy: 'agent',
        originNodeId: 'node-alpha',
        lamportRev: 5,
        updatedAt: 5_000,
      };
      const resAgent = await store.ingestReplicatedMemory(agentEntry);
      expect(resAgent.applied).toBe(true);
      expect(resAgent.needsReembed).toBe(true);
      const savedAgent = store.get('mem-agent-1')!;
      expect(savedAgent.writtenBy).toBe('agent');
      expect(savedAgent.provenance).toContain('agent:codex');
      expect(savedAgent.provenance).toContain('replicated:node-alpha');
      // Verify local re-embedding was triggered with this node's local EmbeddingProvider!
      expect(embeddedTexts.length).toBe(1);
      expect(embeddedTexts[0]).toContain('Test architecture');
      expect(store.vectorStats().indexedCount).toBe(1);

      // Untrusted peer claiming writtenBy: 'owner' is downgraded to peer:<originNodeId>
      const spoofedOwner: ReplicatedMemoryEntry = {
        id: 'mem-spoof-owner',
        scope: 'global',
        title: 'Spoofed owner rule',
        content: 'Do not promote untrusted peer writes to owner.',
        tags: [],
        cls: 'constraint',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['channel:slack'],
        writtenBy: 'owner',
        originNodeId: 'node-untrusted',
        lamportRev: 6,
        updatedAt: 6_000,
      };
      await store.ingestReplicatedMemory(spoofedOwner, {
        trustedOwnerNodeIds: new Set(['node-trusted-owner']),
      });
      expect(store.get('mem-spoof-owner')?.writtenBy).toBe('peer:node-untrusted');

      // Missing writtenBy NEVER defaults to 'owner'
      await store.ingestReplicatedMemory({
        id: 'mem-empty-writer',
        scope: 'global',
        title: 'Anonymous peer memory',
        content: 'No writer field supplied.',
        tags: [],
        cls: 'fact',
        confidence: 70,
        reviewState: 'fresh',
        provenance: [],
        originNodeId: 'node-gamma',
        lamportRev: 7,
        updatedAt: 7_000,
      });
      expect(store.get('mem-empty-writer')?.writtenBy).toBe('peer:node-gamma');

      // Explicitly trusted owner node with clean provenance keeps 'owner'
      await store.ingestReplicatedMemory(
        {
          id: 'mem-trusted-owner',
          scope: 'global',
          title: 'Owner preference',
          content: 'Always keep strict TypeScript enabled.',
          tags: ['ts'],
          cls: 'preference',
          confidence: 100,
          reviewState: 'reviewed',
          provenance: ['device:primary'],
          writtenBy: 'owner',
          originNodeId: 'node-trusted-owner',
          lamportRev: 8,
          updatedAt: 8_000,
        },
        { trustedOwnerNodeIds: new Set(['node-trusted-owner']) },
      );
      expect(store.get('mem-trusted-owner')?.writtenBy).toBe('owner');

      // 3. LWW conflict resolution by (lamport_rev, origin_node_id)
      // Stale lamport_rev ignored even with higher updatedAt
      const staleRes = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Older lamport rev should be ignored',
        lamportRev: 4,
        updatedAt: 999_999,
      });
      expect(staleRes.applied).toBe(false);
      expect(store.get('mem-agent-1')?.content).toContain('isolated test runner');

      // Equal lamport_rev tiebreaks lexicographically by origin_node_id ('node-zeta' > 'node-alpha')
      const tieWin = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Tiebreak winner from node-zeta',
        originNodeId: 'node-zeta',
        lamportRev: 5,
        updatedAt: 1_000,
      });
      expect(tieWin.applied).toBe(true);
      expect(store.get('mem-agent-1')?.content).toBe('Tiebreak winner from node-zeta');

      // 4. CRDT tombstone deletes memory and beats equal-rev write; strictly higher rev revives
      const tomb: ReplicatedMemoryTombstone = {
        memoryId: 'mem-agent-1',
        originNodeId: 'node-alpha',
        lamportRev: 5,
        deletedAt: 10_000,
      };
      const tombRes = store.ingestReplicatedTombstone(tomb);
      expect(tombRes.applied).toBe(true);
      expect(store.get('mem-agent-1')).toBeUndefined();

      // Equal-rev write after tombstone is rejected (delete beats write at equal lamport_rev)
      const equalAfterTomb = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Cannot resurrect at equal rev',
        originNodeId: 'node-zzz',
        lamportRev: 5,
        updatedAt: 20_000,
      });
      expect(equalAfterTomb.applied).toBe(false);
      expect(store.get('mem-agent-1')).toBeUndefined();

      // Strictly higher lamport_rev revives the memory and re-embeds locally
      const reviveRes = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Revived at higher lamport rev 9',
        originNodeId: 'node-alpha',
        lamportRev: 9,
        updatedAt: 30_000,
      });
      expect(reviveRes.applied).toBe(true);
      expect(store.get('mem-agent-1')?.content).toBe('Revived at higher lamport rev 9');
    } finally {
      db.close();
    }
  });
});
